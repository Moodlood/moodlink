/**
 * MoodLink Runtime Paths, Safe Binary Extraction & Structured File Logging
 * Centralizes writable directories under %LOCALAPPDATA%\MoodLink so both
 * `npm start` and packaged `moodlink.exe` behave identically on any PC.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MB
let loggerInitialized = false;

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
  return dirPath;
}

function getAppDataRoot() {
  const preferred = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'MoodLink')
    : path.join(os.homedir(), '.moodlink');

  try {
    return ensureDir(preferred);
  } catch (e) {
    const fallback = path.join(os.tmpdir(), 'MoodLink');
    return ensureDir(fallback);
  }
}

function getBinDir() {
  return ensureDir(path.join(getAppDataRoot(), 'bin'));
}

function getLogsDir() {
  return ensureDir(path.join(getAppDataRoot(), 'logs'));
}

function getWebViewDataDir() {
  return ensureDir(path.join(getAppDataRoot(), 'webview2'));
}

function getLogFilePath() {
  return path.join(getLogsDir(), 'moodlink.log');
}

function getSourceBinDir() {
  return path.join(__dirname, 'bin');
}

function getServerDir() {
  return __dirname;
}

function computeFileHash(filePath) {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

/**
 * Safely copies srcPath -> destPath only when missing or content differs.
 * Never crashes if destPath already exists and is locked (EBUSY / EPERM).
 */
function syncFile(srcPath, destPath) {
  if (!srcPath || !fs.existsSync(srcPath)) {
    return {
      path: destPath,
      copied: false,
      exists: fs.existsSync(destPath),
      upToDate: false,
      locked: false,
      error: `Source file not found: ${srcPath}`
    };
  }

  ensureDir(path.dirname(destPath));

  if (fs.existsSync(destPath)) {
    try {
      const srcStat = fs.statSync(srcPath);
      const destStat = fs.statSync(destPath);
      if (srcStat.size === destStat.size && computeFileHash(srcPath) === computeFileHash(destPath)) {
        return {
          path: destPath,
          copied: false,
          exists: true,
          upToDate: true,
          locked: false,
          error: null
        };
      }
    } catch (e) {
      // Fall through and attempt copy
    }
  }

  try {
    fs.copyFileSync(srcPath, destPath);
    return {
      path: destPath,
      copied: true,
      exists: true,
      upToDate: true,
      locked: false,
      error: null
    };
  } catch (err) {
    const isLock = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
    const stillExists = fs.existsSync(destPath);
    if (isLock && stillExists) {
      return {
        path: destPath,
        copied: false,
        exists: true,
        upToDate: false,
        locked: true,
        error: err.message
      };
    }
    return {
      path: destPath,
      copied: false,
      exists: stillExists,
      upToDate: false,
      locked: Boolean(isLock),
      error: err.message
    };
  }
}

const DEFAULT_RUNTIME_FILES = [
  'ui.exe',
  'mouse.exe',
  'bt-serial.exe',
  'SoundVolumeView.exe',
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll',
  'icon.ico',
  'mouse.cs',
  'bt-serial.cs'
];

function resolveSourceFile(filename, customSrcBinDir, customServerDir) {
  const binDir = customSrcBinDir || getSourceBinDir();
  const srvDir = customServerDir || getServerDir();

  const inBin = path.join(binDir, filename);
  if (fs.existsSync(inBin)) return inBin;

  const inServer = path.join(srvDir, filename);
  if (fs.existsSync(inServer)) return inServer;

  return inBin;
}

function syncRuntimeBinaries(options = {}) {
  const files = options.files || DEFAULT_RUNTIME_FILES;
  const destDir = options.destDir || getBinDir();
  const srcBinDir = options.srcBinDir || getSourceBinDir();
  const serverDir = options.serverDir || getServerDir();

  ensureDir(destDir);
  const results = {};

  for (const filename of files) {
    const srcPath = resolveSourceFile(filename, srcBinDir, serverDir);
    const destPath = path.join(destDir, filename);
    results[filename] = syncFile(srcPath, destPath);
  }

  return results;
}

function resolveRuntimeBinary(filename) {
  const binDir = getBinDir();
  const destPath = path.join(binDir, filename);
  if (fs.existsSync(destPath)) return destPath;

  const srcPath = resolveSourceFile(filename);
  const res = syncFile(srcPath, destPath);
  return res.exists ? destPath : srcPath;
}

function formatLogArg(arg) {
  if (arg instanceof Error) return arg.stack || arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch (e) {
    return String(arg);
  }
}

function initLogger() {
  if (loggerInitialized) return getLogFilePath();
  loggerInitialized = true;

  const logFile = getLogFilePath();
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
      const prev = path.join(getLogsDir(), 'moodlink.prev.log');
      try {
        if (fs.existsSync(prev)) fs.unlinkSync(prev);
        fs.renameSync(logFile, prev);
      } catch (e) {}
    }
  } catch (e) {}

  const appendLine = (level, args) => {
    try {
      const ts = new Date().toISOString();
      const msg = args.map(formatLogArg).join(' ');
      fs.appendFileSync(logFile, `[${ts}] [${level}] ${msg}\n`, 'utf8');
    } catch (e) {}
  };

  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  console.log = (...args) => {
    appendLine('INFO', args);
    origLog(...args);
  };
  console.warn = (...args) => {
    appendLine('WARN', args);
    origWarn(...args);
  };
  console.error = (...args) => {
    appendLine('ERROR', args);
    origError(...args);
  };

  appendLine('INFO', [`=== MoodLink session started (pid=${process.pid}, pkg=${Boolean(process.pkg)}, node=${process.version}) ===`]);
  return logFile;
}

module.exports = {
  ensureDir,
  getAppDataRoot,
  getBinDir,
  getLogsDir,
  getWebViewDataDir,
  getLogFilePath,
  getSourceBinDir,
  getServerDir,
  computeFileHash,
  syncFile,
  syncRuntimeBinaries,
  resolveRuntimeBinary,
  initLogger,
  DEFAULT_RUNTIME_FILES
};

