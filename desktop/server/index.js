const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const QRCode = require('qrcode');
const SystemControl = require('./system-control');
const FileManager = require('./file-manager');
const network = require('./network');
const {
  syncRuntimeBinaries,
  resolveRuntimeBinary,
  getLogsDir,
  getLogFilePath
} = require('./runtime-paths');

const EventEmitter = require('events');
class ServerEvents extends EventEmitter {}
const serverEvents = new ServerEvents();

let io = null;
let httpServer = null;
let activePort = 3847;
let connectedDevices = new Map();
let pairingCode = null;
const systemControl = new SystemControl();
const fileManager = new FileManager();

const uploadsDir = path.join(os.homedir(), 'Downloads', 'MoodLinkUploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const clipboardDir = path.join(uploadsDir, 'clipboard');
if (!fs.existsSync(clipboardDir)) fs.mkdirSync(clipboardDir, { recursive: true });

const tokensFile = path.join(os.homedir(), '.moodlink_tokens.json');
let pairedTokens = new Set();
try {
  if (fs.existsSync(tokensFile)) {
    const raw = fs.readFileSync(tokensFile, 'utf8');
    pairedTokens = new Set(JSON.parse(raw));
  }
} catch (e) {
  pairedTokens = new Set();
}

function saveToken(token) {
  if (!token) return;
  pairedTokens.add(token);
  try {
    fs.writeFileSync(tokensFile, JSON.stringify([...pairedTokens]));
  } catch (e) {}
}

function getLocalIP() {
  return network.getPreferredIP();
}

let udpServer = null;
let udpBeaconInterval = null;
let screenshotRelayHandler = null;
let foregroundRelayHandler = null;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${uuidv4().slice(0, 8)}${path.extname(file.originalname)}`)
});
const upload = multer({ storage, limits: { fileSize: 500 * 1024 * 1024 } });

function generatePairingCode() {
  pairingCode = Math.floor(100000 + Math.random() * 900000).toString();
  return pairingCode;
}

async function startServer(port = 3847, options = {}) {
  const enableUdp = options.enableUdp !== false;
  syncRuntimeBinaries();

  const app = express();
  httpServer = http.createServer(app);

  io = new Server(httpServer, {
    cors: { origin: '*', methods: ['GET', 'POST'] },
    maxHttpBufferSize: 50 * 1024 * 1024
  });

  app.use(express.json());
  app.use(express.static(path.join(__dirname, '..', 'renderer')));

  // Enable CORS for all routes
  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, x-sender');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(200);
    }
    next();
  });

  // REST endpoints
  app.get('/health', (req, res) => res.json({
    status: 'ok',
    name: 'MoodLink',
    version: '1.0.0',
    port: activePort,
    pid: process.pid
  }));

  app.post('/api/focus', (req, res) => {
    serverEvents.emit('window:focus');
    res.json({ ok: true });
  });

  app.get('/api/status', (req, res) => {
    const devices = Array.from(connectedDevices.values());
    res.json({
      connected: devices.length > 0,
      devices: devices,
      device: devices[0] || null,
      totalDevices: devices.length,
      pairingCode: pairingCode,
      ip: getLocalIP(),
      port: activePort
    });
  });

  app.get('/api/pairing', (req, res) => {
    const code = pairingCode || generatePairingCode();
    res.json({ code, devices: connectedDevices.size, ip: getLocalIP(), port: activePort });
  });

  app.get('/api/diagnostics', async (req, res) => {
    try {
      const firewall = await network.checkFirewallStatus(activePort, 3848);
      const svvPath = resolveRuntimeBinary('SoundVolumeView.exe');
      const uiPath = resolveRuntimeBinary('ui.exe');
      res.json({
        status: 'ok',
        version: '1.0.0',
        port: activePort,
        udpPort: 3848,
        ip: getLocalIP(),
        interfaces: network.listCandidateInterfaces(),
        firewall,
        drivers: {
          ...systemControl.getHealth(),
          soundVolumeView: fs.existsSync(svvPath),
          uiExe: fs.existsSync(uiPath)
        },
        logPath: getLogFilePath(),
        logsDir: getLogsDir()
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/network/select', (req, res) => {
    const ip = req.body && req.body.ip ? String(req.body.ip) : 'auto';
    const result = network.setPreferredIP(ip);
    if (!result.ok) {
      return res.status(400).json(result);
    }
    res.json(result);
  });

  app.post('/api/firewall/fix', async (req, res) => {
    const fixResult = await network.requestFirewallFix(activePort, 3848);
    const firewall = await network.checkFirewallStatus(activePort, 3848);
    res.json({ ...fixResult, firewall });
  });

  app.post('/api/open-logs', (req, res) => {
    try {
      execFile('explorer.exe', [getLogsDir()], { windowsHide: true }, () => {});
      res.json({ ok: true, path: getLogsDir() });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  const musicDir = path.join(uploadsDir, 'music');
  if (!fs.existsSync(musicDir)) fs.mkdirSync(musicDir, { recursive: true });

  const musicStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, musicDir),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_')}`)
  });
  const musicUpload = multer({ storage: musicStorage, limits: { fileSize: 150 * 1024 * 1024 } });

  app.get('/api/qrcode', async (req, res) => {
    try {
      const ip = getLocalIP();
      const interfaces = network.listCandidateInterfaces();
      const code = (req.query.refresh === '1' || !pairingCode) ? generatePairingCode() : pairingCode;
      const qrData = JSON.stringify({ ip, port: activePort, code, app: 'moodlink', secure: false });
      const qr = await QRCode.toDataURL(qrData, { width: 256, color: { dark: '#facc15', light: '#000000' } });
      res.json({ qr, code, ip, port: activePort, interfaces });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Music Casting & HTTP Range Streaming (Phone -> PC Speakers)
  app.post('/api/audio/cast', musicUpload.single('audio'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No audio file received' });
    const title = req.body.title || req.file.originalname;
    const artist = req.body.artist || 'Phone Music';
    const musicInfo = {
      id: uuidv4(),
      title,
      artist,
      filename: req.file.filename,
      url: `/api/audio/stream/${req.file.filename}`,
      size: req.file.size,
      timestamp: Date.now()
    };
    io.emit('music:loaded', musicInfo);
    res.json(musicInfo);
  });

  app.get('/api/audio/stream/:filename', (req, res) => {
    const filePath = path.join(musicDir, path.basename(req.params.filename));
    if (!fs.existsSync(filePath)) return res.status(404).send('Audio not found');
    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.wav': 'audio/wav',
      '.flac': 'audio/flac',
      '.aac': 'audio/aac',
      '.ogg': 'audio/ogg'
    };
    const contentType = mimeTypes[ext] || 'audio/mpeg';

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
      const chunksize = (end - start) + 1;
      const file = fs.createReadStream(filePath, { start, end });
      const head = {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': chunksize,
        'Content-Type': contentType,
      };
      res.writeHead(206, head);
      file.pipe(res);
    } else {
      const head = {
        'Content-Length': fileSize,
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes'
      };
      res.writeHead(200, head);
      fs.createReadStream(filePath).pipe(res);
    }
  });

  // Direct Phone Photo to Windows Clipboard (Native STA helper)
  app.post('/api/clipboard/image', upload.single('image'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No image' });
    try {
      await systemControl.setClipboardImage(req.file.path);
      io.emit('clipboard:image:received', { url: `/api/download/${req.file.filename}`, name: req.file.originalname });
      res.json({ ok: true, name: req.file.originalname });
    } catch (err) {
      console.error('[MoodLink] Failed to inject image to Windows clipboard:', err.message);
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/clipboard/download/:filename', (req, res) => {
    const fp = path.join(clipboardDir, path.basename(req.params.filename));
    fs.existsSync(fp) ? res.download(fp) : res.status(404).json({ error: 'Not found' });
  });

  app.post('/api/upload', upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const sender = req.headers['x-sender'] || 'unknown';
    const info = {
      id: uuidv4(),
      name: req.file.originalname,
      path: req.file.path,
      size: req.file.size,
      savedAs: req.file.filename,
      sender: sender,
      url: `/api/download/${req.file.filename}`,
      timestamp: Date.now()
    };
    io.emit('file:available', info);
    io.emit('file:received', info);
    res.json(info);
  });

  app.post('/api/open-folder', (req, res) => {
    try {
      execFile('explorer.exe', [uploadsDir], { windowsHide: true }, () => {});
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/download/:filename', (req, res) => {
    const fp = path.join(uploadsDir, path.basename(req.params.filename));
    fs.existsSync(fp) ? res.download(fp) : res.status(404).json({ error: 'Not found' });
  });

  app.get('/api/files', (req, res) => {
    try { res.json(fileManager.listDirectory(req.query.path || uploadsDir)); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/system', async (req, res) => {
    try { res.json(await systemControl.getSystemInfo()); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  // Socket.IO event handling
  setupSocketEvents(io);

  return new Promise((resolve, reject) => {
    let attempts = 0;
    const maxAttempts = 5;
    let tryPort = port;

    httpServer.on('error', (err) => {
      console.error('[MoodLink] HTTP Server error:', err.message);
      if (err.code === 'EADDRINUSE' && tryPort !== 0 && attempts < maxAttempts) {
        attempts++;
        tryPort += 1;
        console.warn(`[MoodLink] Port in use, attempting to bind on port ${tryPort}...`);
        try {
          httpServer.listen(tryPort, '0.0.0.0');
        } catch (e) {
          reject(e);
        }
      } else {
        reject(err);
      }
    });

    httpServer.listen(tryPort, '0.0.0.0', () => {
      activePort = httpServer.address().port;
      generatePairingCode();
      console.log(`[MoodLink] Server listening on http://${getLocalIP()}:${activePort}`);

      if (enableUdp) {
        startUdpDiscovery(activePort);
      }

      resolve(httpServer);
    });
  });
}

function startUdpDiscovery(boundPort) {
  try {
    const dgram = require('dgram');
    udpServer = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udpServer.on('error', (err) => {
      console.warn('[MoodLink UDP] Beacon warning:', err.message);
    });
    udpServer.on('message', (msg, rinfo) => {
      const str = msg.toString().trim();
      if (str === 'MOODLINK_DISCOVER') {
        const reply = JSON.stringify({
          app: 'moodlink',
          name: os.hostname(),
          ip: getLocalIP(),
          port: boundPort,
          version: '1.0.0'
        });
        udpServer.send(reply, rinfo.port, rinfo.address, () => {});
      }
    });
    udpServer.bind(3848, () => {
      try {
        udpServer.setBroadcast(true);
        udpBeaconInterval = setInterval(() => {
          try {
            const beacon = JSON.stringify({
              app: 'moodlink',
              name: os.hostname(),
              ip: getLocalIP(),
              port: boundPort,
              timestamp: Date.now()
            });
            const targets = network.getBroadcastAddresses();
            for (const target of targets) {
              udpServer.send(beacon, 3848, target, () => {});
            }
          } catch (e) {}
        }, 3500);
      } catch (e) {}
    });
  } catch (e) {
    console.warn('[MoodLink UDP] Bind error:', e.message);
  }
}

function setupSocketEvents(ioInstance) {
  // Detach any prior relay handlers (safe across restarts/tests)
  if (screenshotRelayHandler) serverEvents.off('pc:screenshot:captured', screenshotRelayHandler);
  if (foregroundRelayHandler) serverEvents.off('app:foreground:changed', foregroundRelayHandler);

  screenshotRelayHandler = (filename) => {
    ioInstance.emit('clipboard:pc:screenshot', {
      name: filename,
      url: `/api/clipboard/download/${filename}`,
      timestamp: Date.now()
    });
  };
  serverEvents.on('pc:screenshot:captured', screenshotRelayHandler);

  // Existing Android APK (PCControlScreen.js) expects plain string appName
  foregroundRelayHandler = (appName) => {
    ioInstance.emit('system:foreground:changed', String(appName || ''));
  };
  serverEvents.on('app:foreground:changed', foregroundRelayHandler);

  ioInstance.on('connection', (socket) => {
    console.log(`[MoodLink] Client connected: ${socket.id}`);

    if (connectedDevices.size > 0) {
      const existingDev = Array.from(connectedDevices.values())[0];
      socket.emit('device:connected', { device: existingDev, totalDevices: connectedDevices.size });
    }

    let previousPairingCode = null;

    socket.on('device:query', () => {
      if (connectedDevices.size > 0) {
        const existingDev = Array.from(connectedDevices.values())[0];
        socket.emit('device:connected', { device: existingDev, totalDevices: connectedDevices.size });
      } else {
        socket.emit('device:disconnected', { totalDevices: 0 });
      }
    });

    socket.on('pair:request', (data) => {
      if (data && (data.code === pairingCode || (previousPairingCode && data.code === previousPairingCode))) {
        const dev = { id: socket.id, name: data.deviceName || 'Phone', type: data.deviceType || 'phone', connectedAt: Date.now(), transport: 'wifi' };
        connectedDevices.set(socket.id, dev);
        previousPairingCode = data.code;
        const authToken = uuidv4();
        saveToken(authToken);
        socket.emit('pair:success', { device: dev, authToken });
        ioInstance.emit('device:connected', { device: dev, totalDevices: connectedDevices.size });
        serverEvents.emit('device:connected', dev);
        generatePairingCode();
        console.log(`[MoodLink] Paired device via PIN: ${dev.name}`);
      } else {
        socket.emit('pair:failed', { error: 'Invalid pairing code' });
      }
    });

    socket.on('pair:token', (data) => {
      if (data && data.token && pairedTokens.has(data.token)) {
        const dev = { id: socket.id, name: data.deviceName || 'Phone', type: data.deviceType || 'phone', connectedAt: Date.now(), transport: 'wifi' };
        connectedDevices.set(socket.id, dev);
        socket.emit('pair:success', { device: dev, authToken: data.token });
        ioInstance.emit('device:connected', { device: dev, totalDevices: connectedDevices.size });
        serverEvents.emit('device:connected', dev);
        console.log(`[MoodLink] Reconnected device via saved token: ${dev.name}`);
      } else {
        socket.emit('pair:failed', { error: 'Invalid or expired session token. Forget the saved PC and scan QR code again.' });
      }
    });

    // Mouse
    socket.on('mouse:move', (d) => d && systemControl.moveMouse(d.dx, d.dy).catch(() => {}));
    socket.on('mouse:click', (d) => systemControl.click((d && d.button) || 'left').catch(() => {}));
    socket.on('mouse:doubleclick', () => systemControl.doubleClick().catch(() => {}));
    socket.on('mouse:scroll', (d) => d && systemControl.scroll(d.dx || 0, d.dy || 0).catch(() => {}));

    // Keyboard
    socket.on('key:press', (d) => d && systemControl.keyPress(d.key, d.modifiers || []).catch(() => {}));
    socket.on('key:type', (d) => d && systemControl.typeText(d.text).catch(() => {}));
    socket.on('key:combo', (d) => d && systemControl.keyCombo(d.keys).catch(() => {}));

    // Volume (Native Windows Core Audio)
    socket.on('volume:get', async () => {
      try { socket.emit('volume:level', { level: await systemControl.getVolume() }); } catch (e) {}
    });
    socket.on('volume:set', async (d) => {
      try {
        if (!d || typeof d.level === 'undefined') return;
        const level = await systemControl.setVolume(d.level);
        ioInstance.emit('volume:changed', { level });
      } catch (e) {}
    });
    socket.on('volume:mute', () => systemControl.toggleMute().catch(() => {}));

    // Per-App Audio Mixer (SoundVolumeView from runtime bin)
    socket.on('audio:mixer:get', () => {
      const svvExe = resolveRuntimeBinary('SoundVolumeView.exe');
      if (!fs.existsSync(svvExe)) {
        console.warn('[MoodLink] SoundVolumeView.exe not found at:', svvExe);
        return socket.emit('audio:mixer:data', []);
      }
      const jsonPath = path.join(os.tmpdir(), `moodlink_volumes_${process.pid}_${Date.now()}.json`);

      execFile(svvExe, ['/sjson', jsonPath], { windowsHide: true, timeout: 5000 }, (err) => {
        try {
          if (err || !fs.existsSync(jsonPath)) {
            if (err) console.warn('[MoodLink] SoundVolumeView error:', err.message);
            return socket.emit('audio:mixer:data', []);
          }

          const rawBuf = fs.readFileSync(jsonPath);
          let raw;
          if (rawBuf.length >= 2 && rawBuf[0] === 0xFF && rawBuf[1] === 0xFE) {
            raw = rawBuf.toString('utf16le');
          } else {
            raw = rawBuf.toString('utf8');
          }
          const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));

          const devDefault = parsed.find(i => i.Type === 'Device' && i.Direction === 'Render' && (i.Default === 'Render' || i.Default === 'Capture/Render'));
          const activeDevName = devDefault ? (devDefault['Device Name'] || devDefault.Name) : '';

          const cleanMap = new Map();
          for (const item of parsed) {
            if (item.Type !== 'Application' || item.Direction !== 'Render') continue;

            const devName = item['Device Name'] || '';
            if (activeDevName && devName && !devName.includes(activeDevName) && !activeDevName.includes(devName)) {
              continue;
            }

            const procPath = item['Process Path'] || '';
            let displayName = item.Name || '';

            if (procPath) {
              const exe = path.basename(procPath).toLowerCase().replace('.exe', '');
              const friendly = {
                'chrome': 'Google Chrome',
                'spotify': 'Spotify',
                'code': 'VS Code',
                'msedge': 'Microsoft Edge',
                'firefox': 'Firefox',
                'vlc': 'VLC Media Player',
                'mpv': 'MPV Player',
                'discord': 'Discord',
                'shellexperiencehost': 'Windows Shell',
                'explorer': 'File Explorer',
                'obs64': 'OBS Studio',
                'steam': 'Steam'
              };
              displayName = friendly[exe] || (exe.charAt(0).toUpperCase() + exe.slice(1));
            } else if (displayName.includes('Windows') || displayName.includes('System Sounds')) {
              displayName = 'System Sounds';
            }

            if (!cleanMap.has(displayName)) {
              cleanMap.set(displayName, {
                id: item['Command-Line Friendly ID'] || item['Item ID'] || item.Name,
                name: displayName,
                volume: Math.round(parseFloat(item['Volume Percent'] || 0)),
                muted: item.Muted === 'Yes'
              });
            }
          }

          socket.emit('audio:mixer:data', [...cleanMap.values()]);
        } catch (e) {
          console.error('[MoodLink] Mixer parse error:', e.message);
          socket.emit('audio:mixer:data', []);
        } finally {
          try { if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath); } catch (e) {}
        }
      });
    });

    socket.on('audio:mixer:set', (d) => {
      if (d && typeof d.volume === 'number') {
        const svvExe = resolveRuntimeBinary('SoundVolumeView.exe');
        const target = String(d.id || d.name || '').replace(/"/g, '').trim();
        const vol = Math.max(0, Math.min(100, Math.round(d.volume)));
        if (target && fs.existsSync(svvExe)) {
          execFile(svvExe, ['/SetVolume', target, String(vol)], { windowsHide: true, timeout: 4000 }, () => {});
        }
      }
    });

    // Media
    socket.on('media:play', () => systemControl.mediaPlay());
    socket.on('media:next', () => systemControl.mediaNext());
    socket.on('media:prev', () => systemControl.mediaPrev());

    // System commands (compatible with both desktop `:confirmed` and mobile confirmed Alert events)
    socket.on('system:lock', () => systemControl.lock());
    socket.on('system:sleep', () => systemControl.sleep());
    socket.on('system:shutdown', () => systemControl.shutdown());
    socket.on('system:restart', () => systemControl.restart());
    socket.on('system:shutdown:confirmed', () => systemControl.shutdown());
    socket.on('system:restart:confirmed', () => systemControl.restart());

    // System info
    socket.on('system:info', async () => {
      try { socket.emit('system:info:data', await systemControl.getSystemInfo()); } catch (e) {}
    });

    // Apps & Macros
    socket.on('apps:list', async () => {
      try { socket.emit('apps:list:data', await systemControl.getRunningApps()); } catch (e) {}
    });
    socket.on('app:launch', async (d) => {
      try { if (d) await systemControl.launchApp(d.app || d.path); } catch (e) {}
    });
    socket.on('app:kill', async (d) => {
      try { if (d) await systemControl.killApp(d.pid); } catch (e) {}
    });
    socket.on('macro:exec', (d) => {
      if (d && (d.combo || d.keys)) systemControl.keyCombo(d.combo || d.keys).catch(() => {});
    });

    // Bi-directional Music Streaming
    socket.on('music:control', (d) => ioInstance.emit('music:control', d));
    socket.on('music:progress', (d) => socket.broadcast.emit('music:progress', d));

    // Bi-directional Alerts & Status
    socket.on('pc:ping', () => ioInstance.emit('pc:ping'));
    socket.on('phone:status', (d) => ioInstance.emit('phone:status:update', d));

    // Clipboard (includes both `type` and `contentType` for existing Android APK compatibility)
    socket.on('clipboard:send', (d) => {
      if (!d) return;
      const clipType = d.type || d.contentType || 'text';
      socket.broadcast.emit('clipboard:received', {
        content: d.content,
        type: clipType,
        contentType: clipType,
        from: connectedDevices.get(socket.id)?.name || 'Desktop PC',
        timestamp: Date.now()
      });
    });

    // WebRTC signaling & Audio loopback
    socket.on('webrtc:offer', (d) => socket.broadcast.emit('webrtc:offer', { ...d, from: socket.id }));
    socket.on('webrtc:answer', (d) => d && d.to && ioInstance.to(d.to).emit('webrtc:answer', { ...d, from: socket.id }));
    socket.on('webrtc:ice', (d) => {
      if (!d) return;
      d.to ? ioInstance.to(d.to).emit('webrtc:ice', { ...d, from: socket.id }) : socket.broadcast.emit('webrtc:ice', { ...d, from: socket.id });
    });
    socket.on('webrtc:stream:stopped', (d) => socket.broadcast.emit('webrtc:stream:stopped', d));
    socket.on('pc:audio:toggle', () => ioInstance.emit('pc:audio:toggle:request'));
    socket.on('pc:audio:streaming:status', (d) => socket.broadcast.emit('pc:audio:streaming:status', d));

    // Bluetooth
    socket.on('bluetooth:scan', async () => {
      try {
        const ports = await systemControl.getBluetoothComPorts();
        socket.emit('bluetooth:devices', ports);
      } catch (e) {
        socket.emit('bluetooth:devices', []);
      }
    });

    socket.on('bluetooth:connect', (data) => {
      const port = data && data.port;
      const success = port && systemControl.connectBluetoothBridge(port, (text) => {
        try {
          const parsed = JSON.parse(text);
          if (parsed.event === 'mouse:move') {
            systemControl.moveMouse(parsed.payload.dx, parsed.payload.dy).catch(() => {});
          } else if (parsed.event === 'mouse:click') {
            systemControl.click(parsed.payload.button || 'left').catch(() => {});
          } else if (parsed.event === 'key:press') {
            systemControl.keyPress(parsed.payload.key, parsed.payload.modifiers || []).catch(() => {});
          } else if (parsed.event === 'key:type') {
            systemControl.typeText(parsed.payload.text).catch(() => {});
          }
        } catch (e) {}
      });
      if (success) {
        const dev = { id: socket.id, name: 'Phone (Bluetooth)', type: 'phone', transport: 'bluetooth', connectedAt: Date.now() };
        connectedDevices.set(socket.id, dev);
        socket.emit('pair:success', { device: dev });
        ioInstance.emit('device:connected', { device: dev, totalDevices: connectedDevices.size });
      } else {
        socket.emit('pair:failed', { error: 'Failed to start Bluetooth COM bridge' });
      }
    });

    // Presentation Laser Pointer & Screen Annotation Ink
    socket.on('laser:move', (d) => d && serverEvents.emit('laser', d));
    socket.on('laser:ink', (d) => d && serverEvents.emit('laser_ink', d));

    // Phone control
    socket.on('phone:command', (d) => socket.broadcast.emit('phone:command', d));

    // Disconnect
    socket.on('disconnect', () => {
      const dev = connectedDevices.get(socket.id);
      if (dev) {
        connectedDevices.delete(socket.id);
        ioInstance.emit('device:disconnected', { device: dev, totalDevices: connectedDevices.size });
        serverEvents.emit('device:disconnected', dev);
      }
    });
  });
}

function stopServer() {
  if (screenshotRelayHandler) {
    serverEvents.off('pc:screenshot:captured', screenshotRelayHandler);
    screenshotRelayHandler = null;
  }
  if (foregroundRelayHandler) {
    serverEvents.off('app:foreground:changed', foregroundRelayHandler);
    foregroundRelayHandler = null;
  }
  if (udpBeaconInterval) {
    clearInterval(udpBeaconInterval);
    udpBeaconInterval = null;
  }
  if (udpServer) {
    try { udpServer.close(); } catch (e) {}
    udpServer = null;
  }
  if (io) {
    try { io.close(); } catch (e) {}
    io = null;
  }
  if (httpServer) {
    try { httpServer.close(); } catch (e) {}
    httpServer = null;
  }
  connectedDevices.clear();
}

function getIO() { return io; }
function getConnectedDevices() { return connectedDevices; }
function getActivePort() { return activePort; }

module.exports = {
  startServer,
  stopServer,
  getIO,
  getConnectedDevices,
  getActivePort,
  serverEvents,
  systemControl,
  network
};
