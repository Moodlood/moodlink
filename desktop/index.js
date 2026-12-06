const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const {
  initLogger,
  syncRuntimeBinaries,
  getBinDir
} = require('./server/runtime-paths');

// Always initialize structured file logging first (%LOCALAPPDATA%\MoodLink\logs\moodlink.log)
const logFile = initLogger();

// Only hide the Windows console window when running as packaged executable (dist/moodlink.exe).
// Keep terminal visible during `npm start` or when `--debug` is passed.
if (process.platform === 'win32' && Boolean(process.pkg) && !process.argv.includes('--debug')) {
  try {
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const user32 = koffi.load('user32.dll');
    const GetConsoleWindow = kernel32.func('GetConsoleWindow', 'void *', []);
    const ShowWindow = user32.func('ShowWindow', 'bool', ['void *', 'int']);
    const hwnd = GetConsoleWindow();
    if (hwnd) {
      ShowWindow(hwnd, 0); // SW_HIDE
    }
  } catch (e) {}
}

const {
  startServer,
  stopServer,
  serverEvents,
  getConnectedDevices,
  systemControl
} = require('./server/index');

const SERVER_PORT = 3847;
let uiProcess = null;
let trayInterval = null;
let shuttingDown = false;

function httpRequestJson(method, port, reqPath, timeoutMs = 600) {
  return new Promise((resolve) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          try { resolve({ status: res.statusCode, data: JSON.parse(body) }); }
          catch (e) { resolve({ status: res.statusCode, data: null }); }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function checkExistingInstance(port) {
  const health = await httpRequestJson('GET', port, '/health', 600);
  if (health && health.status === 200 && health.data && health.data.name === 'MoodLink') {
    console.log(`[MoodLink] Another instance is already running on port ${port} (pid=${health.data.pid}). Focusing existing window...`);
    await httpRequestJson('POST', port, '/api/focus', 800);
    return true;
  }
  return false;
}

function sendToUI(line) {
  if (uiProcess && !uiProcess.killed && uiProcess.stdin && uiProcess.stdin.writable) {
    try {
      uiProcess.stdin.write(line + '\n');
    } catch (e) {}
  }
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (trayInterval) {
    clearInterval(trayInterval);
    trayInterval = null;
  }

  try {
    if (uiProcess && !uiProcess.killed) {
      uiProcess.kill();
    }
  } catch (e) {}

  try {
    systemControl.dispose();
  } catch (e) {}

  try {
    stopServer();
  } catch (e) {}

  console.log(`[MoodLink] Shutdown complete (code=${exitCode}).`);
  process.exit(exitCode);
}

async function bootstrap() {
  console.log(`[MoodLink] Logs: ${logFile}`);

  // Single-instance check: focus already-running MoodLink window instead of colliding
  const alreadyRunning = await checkExistingInstance(SERVER_PORT);
  if (alreadyRunning) {
    systemControl.dispose();
    process.exit(0);
    return;
  }

  // Extract/sync runtime binaries safely without crashing on locked files
  const syncResults = syncRuntimeBinaries();
  const binDir = getBinDir();
  const uiExePath = path.join(binDir, 'ui.exe');

  if (!fs.existsSync(uiExePath)) {
    console.error(`[MoodLink] ui.exe missing at ${uiExePath}. Run "npm run build:native" to compile native helpers.`);
  } else if (syncResults['ui.exe'] && syncResults['ui.exe'].locked) {
    console.warn('[MoodLink] ui.exe was locked during sync; reusing existing runtime copy.');
  }

  // Start the embedded Node.js server
  const serverInstance = await startServer(SERVER_PORT);
  const actualPort = (serverInstance && serverInstance.address()) ? serverInstance.address().port : SERVER_PORT;
  console.log(`[MoodLink] Ready on port ${actualPort} (browser fallback: http://localhost:${actualPort})`);

  if (fs.existsSync(uiExePath)) {
    uiProcess = spawn(uiExePath, [actualPort.toString()], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    uiProcess.stdin.on('error', () => {});

    if (uiProcess.stdout) {
      let stdoutBuf = '';
      uiProcess.stdout.on('data', (buf) => {
        stdoutBuf += buf.toString('utf8');
        let idx;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.startsWith('clipboard_image_captured ')) {
            const filename = line.substring(25).trim();
            serverEvents.emit('pc:screenshot:captured', filename);
          } else if (line.startsWith('app_foreground ')) {
            const appName = line.substring(15).trim();
            serverEvents.emit('app:foreground:changed', appName);
          }
        }
      });
    }

    if (uiProcess.stderr) {
      uiProcess.stderr.on('data', (buf) => {
        const msg = buf.toString('utf8').trim();
        if (msg) console.error('[MoodLink UI]', msg);
      });
    }

    uiProcess.on('error', (err) => {
      console.error('[MoodLink] Failed to start native UI:', err.message);
    });

    uiProcess.on('exit', (code) => {
      console.log(`[MoodLink] UI process exited (code=${code}). Shutting down...`);
      shutdown(0);
    });
  } else {
    console.warn(`[MoodLink] Running headless without native UI. Open http://localhost:${actualPort} in your browser.`);
  }

  // Forward window focus requests (single-instance relaunch)
  serverEvents.on('window:focus', () => {
    sendToUI('window_focus');
  });

  // Forward laser events to the UI process via stdin
  serverEvents.on('laser', (data) => {
    if (!data) return;
    if (data.visible) {
      sendToUI(`laser_move ${data.rx} ${data.ry}`);
    } else {
      sendToUI('laser_hide');
    }
  });

  // Forward ink annotation events to UI process
  serverEvents.on('laser_ink', (data) => {
    if (!data) return;
    if (data.cmd === 'point') {
      const isNew = (data.isNew === true || data.isNew === 1 || data.isNew === '1' || data.isNew === 'true') ? '1' : '0';
      const color = data.color || '1';
      sendToUI(`ink_point ${data.rx} ${data.ry} ${isNew} ${color}`);
    } else if (data.cmd === 'clear') {
      sendToUI('ink_clear');
    }
  });

  // Tray status updates
  let connectedCount = -1;
  trayInterval = setInterval(() => {
    const devs = getConnectedDevices();
    const count = devs ? devs.size : 0;
    if (count !== connectedCount) {
      connectedCount = count;
      sendToUI(`tray_status ${connectedCount > 0 ? connectedCount + ' device(s) connected' : 'Ready'}`);
    }
  }, 2000);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', (err) => {
  console.error('[MoodLink] Uncaught exception:', err);
  shutdown(1);
});
process.on('unhandledRejection', (reason) => {
  console.error('[MoodLink] Unhandled rejection:', reason);
});

bootstrap().catch((err) => {
  console.error('[MoodLink] Fatal startup error:', err);
  shutdown(1);
});
