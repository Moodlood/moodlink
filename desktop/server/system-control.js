/**
 * MoodLink System Control Module
 * Controls mouse, keyboard (SendInput Unicode), native Core Audio volume,
 * STA clipboard images, media, Bluetooth SPP, and system power on Windows.
 * Uses pre-compiled native C# binaries with zero third-party PowerShell modules.
 */
const { exec, execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const {
  syncRuntimeBinaries,
  resolveRuntimeBinary,
  getBinDir
} = require('./runtime-paths');

class SystemControl {
  constructor(options = {}) {
    this.mouseProcess = null;
    this.btProcess = null;
    this.mouseReady = false;
    this.disposed = false;
    this.restartCount = 0;
    this.maxRestarts = 5;
    this.lastError = null;
    this.lastKnownVolume = 50;
    this.lastKnownMuted = false;

    this.mousePos = { x: 0, y: 0 };
    this.screenWidth = 1920;
    this.screenHeight = 1080;

    this._stdoutBuffer = '';
    this._volWaiters = [];
    this._clipWaiters = [];
    this._pingWaiters = [];

    if (options.autoStart !== false && process.platform === 'win32') {
      this._initWinAPI();
    }
  }

  _findCsc() {
    const candidates = [
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return null;
  }

  _initWinAPI() {
    try {
      syncRuntimeBinaries();
    } catch (e) {
      this.lastError = `Binary sync failed: ${e.message}`;
      console.error('[MoodLink] Failed to sync runtime binaries:', e);
    }

    const binDir = getBinDir();
    const mouseExe = resolveRuntimeBinary('mouse.exe');
    const mouseCs = resolveRuntimeBinary('mouse.cs');
    const btExe = resolveRuntimeBinary('bt-serial.exe');
    const btCs = resolveRuntimeBinary('bt-serial.cs');

    if (fs.existsSync(mouseExe)) {
      this._startMouseProcess(mouseExe);
    } else if (fs.existsSync(mouseCs)) {
      // Fallback compile ONLY if running from a source repo before build_ui.bat was run
      const csc = this._findCsc();
      if (csc) {
        const outExe = path.join(binDir, 'mouse.exe');
        console.log('[MoodLink] Pre-compiled mouse.exe not found; compiling fallback...');
        execFile(
          csc,
          ['/nologo', '/optimize+', '/target:winexe', `/out:${outExe}`, '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll', mouseCs],
          { windowsHide: true, timeout: 15000 },
          (err) => {
            if (err) {
              this.lastError = `mouse.cs fallback compile failed: ${err.message}`;
              console.error('[MoodLink] Fallback mouse.cs compile error:', err.message);
            } else {
              this._startMouseProcess(outExe);
            }
          }
        );
      } else {
        this.lastError = 'mouse.exe missing and csc.exe not found';
        console.error('[MoodLink] mouse.exe missing and .NET Framework csc.exe not found');
      }
    }

    if (!fs.existsSync(btExe) && fs.existsSync(btCs)) {
      const csc = this._findCsc();
      if (csc) {
        const outBtExe = path.join(binDir, 'bt-serial.exe');
        execFile(
          csc,
          ['/nologo', '/optimize+', '/target:winexe', `/out:${outBtExe}`, btCs],
          { windowsHide: true, timeout: 15000 },
          (err) => {
            if (err) console.warn('[MoodLink] Fallback bt-serial.cs compile warning:', err.message);
          }
        );
      }
    }
  }

  _startMouseProcess(exeFile) {
    if (this.disposed) return;
    if (!exeFile || !fs.existsSync(exeFile)) {
      this.lastError = `mouse.exe not found at ${exeFile}`;
      return;
    }

    try {
      this.mouseProcess = spawn(exeFile, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
      this.mouseReady = true;
      this.lastError = null;
      this._stdoutBuffer = '';
      console.log(`[MoodLink] Native input & audio driver active (${exeFile})`);

      this.mouseProcess.stdout.on('data', (chunk) => {
        this._stdoutBuffer += chunk.toString('utf8');
        let idx;
        while ((idx = this._stdoutBuffer.indexOf('\n')) !== -1) {
          const line = this._stdoutBuffer.slice(0, idx).trim();
          this._stdoutBuffer = this._stdoutBuffer.slice(idx + 1);
          if (line) this._handleDriverLine(line);
        }
      });

      this.mouseProcess.stderr.on('data', (chunk) => {
        const msg = chunk.toString('utf8').trim();
        if (msg) console.warn('[MoodLink Driver]', msg);
      });

      this.mouseProcess.stdin.on('error', () => {
        // Prevent EPIPE unhandled error if driver exits mid-write
      });

      this.mouseProcess.on('error', (err) => {
        this.mouseReady = false;
        this.lastError = err.message;
        console.error('[MoodLink] Failed to start native mouse/audio driver:', err.message);
      });

      this.mouseProcess.on('exit', (code, signal) => {
        this.mouseReady = false;
        this._flushWaiters(new Error(`Driver exited (code=${code}, signal=${signal})`));
        if (!this.disposed && this.restartCount < this.maxRestarts) {
          this.restartCount++;
          const delay = Math.min(500 * Math.pow(2, this.restartCount - 1), 5000);
          console.warn(`[MoodLink] Native driver exited unexpectedly (code=${code}); restarting in ${delay}ms (attempt ${this.restartCount}/${this.maxRestarts})...`);
          setTimeout(() => this._startMouseProcess(exeFile), delay);
        }
      });
    } catch (err) {
      this.mouseReady = false;
      this.lastError = err.message;
      console.error('[MoodLink] Exception spawning native driver:', err.message);
    }
  }

  _handleDriverLine(line) {
    if (line.startsWith('VOL ')) {
      const parts = line.split(' ');
      const level = parseInt(parts[1], 10);
      const muted = parts[2] === '1';
      if (!isNaN(level)) this.lastKnownVolume = level;
      this.lastKnownMuted = muted;
      const waiter = this._volWaiters.shift();
      if (waiter) waiter.resolve({ level: this.lastKnownVolume, muted });
    } else if (line === 'CLIP_OK') {
      const waiter = this._clipWaiters.shift();
      if (waiter) waiter.resolve({ ok: true });
    } else if (line.startsWith('CLIP_ERR ')) {
      const waiter = this._clipWaiters.shift();
      if (waiter) waiter.reject(new Error(line.substring(9)));
    } else if (line === 'PONG') {
      const waiter = this._pingWaiters.shift();
      if (waiter) waiter.resolve(true);
    }
  }

  _flushWaiters(err) {
    while (this._volWaiters.length) {
      const w = this._volWaiters.shift();
      w.resolve({ level: this.lastKnownVolume, muted: this.lastKnownMuted });
    }
    while (this._clipWaiters.length) {
      const w = this._clipWaiters.shift();
      w.reject(err);
    }
    while (this._pingWaiters.length) {
      const w = this._pingWaiters.shift();
      w.resolve(false);
    }
  }

  // ─── Native Binary Commands ───────────────────────────────────────
  _sendBin(cmd) {
    if (this.mouseProcess && !this.mouseProcess.killed && this.mouseProcess.stdin && this.mouseProcess.stdin.writable) {
      try {
        this.mouseProcess.stdin.write(cmd + '\n');
        return true;
      } catch (e) {
        return false;
      }
    }
    return false;
  }

  getHealth() {
    const mouseExe = resolveRuntimeBinary('mouse.exe');
    const btExe = resolveRuntimeBinary('bt-serial.exe');
    return {
      mouseRunning: Boolean(this.mouseReady && this.mouseProcess && !this.mouseProcess.killed),
      mouseExeExists: fs.existsSync(mouseExe),
      btExeExists: fs.existsSync(btExe),
      restartCount: this.restartCount,
      lastError: this.lastError
    };
  }

  // ─── Mouse Control ──────────────────────────────────────────────
  async moveMouse(dx, dy) {
    this._sendBin(`move_rel ${Math.round(dx)} ${Math.round(dy)}`);
  }

  async click(button = 'left') {
    this._sendBin(`click ${button}`);
  }

  async doubleClick() {
    this._sendBin('click left');
    await new Promise(r => setTimeout(r, 50));
    this._sendBin('click left');
  }

  async scroll(dx, dy) {
    this._sendBin(`scroll ${Math.round(dx)} ${Math.round(dy)}`);
  }

  // ─── Keyboard Control ───────────────────────────────────────────
  async keyPress(key, modifiers = []) {
    const vk = this._keyToVK(key);
    if (vk === null) return;

    const mods = Array.isArray(modifiers) ? [...modifiers] : [];
    for (const mod of mods) {
      const mvk = this._keyToVK(mod);
      if (mvk !== null) this._sendBin(`key ${mvk} down`);
    }

    this._sendBin(`key ${vk} press`);

    for (const mod of mods.reverse()) {
      const mvk = this._keyToVK(mod);
      if (mvk !== null) this._sendBin(`key ${mvk} up`);
    }
  }

  async typeText(text) {
    if (!text) return;
    const b64 = Buffer.from(String(text), 'utf8').toString('base64');
    if (this._sendBin(`type_b64 ${b64}`)) return;

    // Fallback if driver unavailable
    const escaped = String(text).replace(/'/g, "''").replace(/[+^%~(){}[\]]/g, '{$&}');
    this._psExec(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${escaped}')`);
  }

  async keyCombo(keys) {
    if (!keys || keys.length === 0) return;
    const list = [...keys];
    for (const key of list) {
      const vk = this._keyToVK(key);
      if (vk !== null) this._sendBin(`key ${vk} down`);
    }
    for (const key of list.reverse()) {
      const vk = this._keyToVK(key);
      if (vk !== null) this._sendBin(`key ${vk} up`);
    }
  }

  _keyToVK(key) {
    if (!key) return null;
    const map = {
      'a': 0x41, 'b': 0x42, 'c': 0x43, 'd': 0x44, 'e': 0x45, 'f': 0x46,
      'g': 0x47, 'h': 0x48, 'i': 0x49, 'j': 0x4A, 'k': 0x4B, 'l': 0x4C,
      'm': 0x4D, 'n': 0x4E, 'o': 0x4F, 'p': 0x50, 'q': 0x51, 'r': 0x52,
      's': 0x53, 't': 0x54, 'u': 0x55, 'v': 0x56, 'w': 0x57, 'x': 0x58,
      'y': 0x59, 'z': 0x5A,
      '0': 0x30, '1': 0x31, '2': 0x32, '3': 0x33, '4': 0x34,
      '5': 0x35, '6': 0x36, '7': 0x37, '8': 0x38, '9': 0x39,
      'enter': 0x0D, 'return': 0x0D, 'tab': 0x09, 'space': 0x20,
      'backspace': 0x08, 'delete': 0x2E, 'escape': 0x1B, 'esc': 0x1B,
      'shift': 0x10, 'ctrl': 0x11, 'control': 0x11, 'alt': 0x12, 'menu': 0x12,
      'win': 0x5B, 'windows': 0x5B, 'super': 0x5B,
      'left': 0x25, 'up': 0x26, 'right': 0x27, 'down': 0x28,
      'home': 0x24, 'end': 0x23, 'pageup': 0x21, 'pagedown': 0x22,
      'insert': 0x2D, 'printscreen': 0x2C,
      'f1': 0x70, 'f2': 0x71, 'f3': 0x72, 'f4': 0x73, 'f5': 0x74,
      'f6': 0x75, 'f7': 0x76, 'f8': 0x77, 'f9': 0x78, 'f10': 0x79,
      'f11': 0x7A, 'f12': 0x7B,
      'volumeup': 0xAF, 'volumedown': 0xAE, 'volumemute': 0xAD,
      'medianexttrack': 0xB0, 'mediaprevtrack': 0xB1,
      'mediastop': 0xB2, 'mediaplaypause': 0xB3,
    };
    return map[String(key).toLowerCase()] ?? null;
  }

  // ─── Native Windows Core Audio Master Volume (Zero External Modules) ─
  _sendVolumeCmd(cmd) {
    return new Promise((resolve) => {
      if (!this.mouseReady) {
        return resolve({ level: this.lastKnownVolume, muted: this.lastKnownMuted });
      }
      let settled = false;
      const waiter = {
        resolve: (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      };
      const timer = setTimeout(() => {
        const idx = this._volWaiters.indexOf(waiter);
        if (idx >= 0) this._volWaiters.splice(idx, 1);
        waiter.resolve({ level: this.lastKnownVolume, muted: this.lastKnownMuted });
      }, 1500);

      this._volWaiters.push(waiter);
      if (!this._sendBin(cmd)) {
        const idx = this._volWaiters.indexOf(waiter);
        if (idx >= 0) this._volWaiters.splice(idx, 1);
        waiter.resolve({ level: this.lastKnownVolume, muted: this.lastKnownMuted });
      }
    });
  }

  async getVolume() {
    const state = await this._sendVolumeCmd('vol_get');
    return state.level;
  }

  async setVolume(level) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number(level) || 0)));
    this.lastKnownVolume = clamped;
    const state = await this._sendVolumeCmd(`vol_set ${clamped}`);
    return state.level;
  }

  async toggleMute() {
    if (this.mouseReady) {
      await this._sendVolumeCmd('vol_mute');
    } else {
      this._sendBin('key 173 press'); // VK_VOLUME_MUTE fallback
    }
  }

  // ─── Native STA Clipboard Image Injection ────────────────────────
  async setClipboardImage(filePath) {
    if (this.mouseReady) {
      const b64 = Buffer.from(String(filePath), 'utf8').toString('base64');
      return new Promise((resolve, reject) => {
        let settled = false;
        const waiter = {
          resolve: (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        };
        const timer = setTimeout(() => {
          const idx = this._clipWaiters.indexOf(waiter);
          if (idx >= 0) this._clipWaiters.splice(idx, 1);
          waiter.reject(new Error('Clipboard image timeout'));
        }, 5000);

        this._clipWaiters.push(waiter);
        if (!this._sendBin(`clip_img_b64 ${b64}`)) {
          const idx = this._clipWaiters.indexOf(waiter);
          if (idx >= 0) this._clipWaiters.splice(idx, 1);
          waiter.reject(new Error('Native driver unavailable'));
        }
      });
    }

    // Safe fallback using PowerShell -EncodedCommand (avoids all quote/path escaping bugs)
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$img = [System.Drawing.Image]::FromFile($env:MOODLINK_CLIP_IMG)
$bmp = New-Object System.Drawing.Bitmap($img)
[System.Windows.Forms.Clipboard]::SetImage($bmp)
$bmp.Dispose()
$img.Dispose()
`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    return new Promise((resolve, reject) => {
      execFile(
        'powershell.exe',
        ['-STA', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        {
          timeout: 5000,
          windowsHide: true,
          env: { ...process.env, MOODLINK_CLIP_IMG: filePath }
        },
        (err) => {
          if (err) reject(err);
          else resolve({ ok: true });
        }
      );
    });
  }

  // ─── Media Controls ─────────────────────────────────────────────
  mediaPlay() { this._sendBin('key 179 press'); }
  mediaNext() { this._sendBin('key 176 press'); }
  mediaPrev() { this._sendBin('key 177 press'); }

  // ─── System Commands ────────────────────────────────────────────
  shutdown() { exec('shutdown /s /t 5 /f', { windowsHide: true }); }
  restart() { exec('shutdown /r /t 5 /f', { windowsHide: true }); }
  lock() { exec('rundll32.exe user32.dll,LockWorkStation', { windowsHide: true }); }
  sleep() { exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0', { windowsHide: true }); }

  async launchApp(target) {
    if (!target || typeof target !== 'string') return;
    const apps = {
      chrome: 'start "" chrome',
      vscode: 'start "" code',
      code: 'start "" code',
      explorer: 'start "" explorer',
      taskmgr: 'start "" taskmgr',
      calc: 'start "" calc',
      notepad: 'start "" notepad',
      terminal: 'start "" wt || start "" powershell',
      powershell: 'start "" powershell',
      cmd: 'start "" cmd',
      spotify: 'start "" spotify'
    };
    const key = target.toLowerCase().trim();
    if (apps[key]) {
      exec(apps[key], { windowsHide: true }, (err) => {
        if (err) console.error(`[MoodLink] Failed to launch app ${target}:`, err.message);
      });
    } else {
      const safeTarget = target.replace(/"/g, '');
      exec(`start "" "${safeTarget}"`, { windowsHide: true }, () => {});
    }
  }

  // ─── System Info ────────────────────────────────────────────────
  async getSystemInfo() {
    try {
      const si = require('systeminformation');
      const [cpu, mem, battery] = await Promise.all([
        si.currentLoad(), si.mem(), si.battery()
      ]);
      return {
        cpu: { usage: Math.round(cpu.currentLoad) },
        memory: {
          total: Math.round(mem.total / 1073741824 * 10) / 10,
          used: Math.round(mem.used / 1073741824 * 10) / 10,
          percent: Math.round(mem.used / mem.total * 100)
        },
        battery: {
          percent: battery.percent,
          charging: battery.isCharging,
          hasBattery: battery.hasBattery
        },
        screen: { width: this.screenWidth, height: this.screenHeight }
      };
    } catch (err) {
      return { error: err.message };
    }
  }

  // ─── App Control ────────────────────────────────────────────────
  async getRunningApps() {
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "Get-Process | Where-Object {$_.MainWindowTitle -ne ''} | Select-Object Id, ProcessName, MainWindowTitle | ConvertTo-Json -Compress"],
        { timeout: 5000, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout || !stdout.trim()) return resolve([]);
          try {
            let apps = JSON.parse(stdout);
            if (!Array.isArray(apps)) apps = [apps];
            resolve(apps.map(a => ({
              pid: a.Id, name: a.ProcessName, title: a.MainWindowTitle
            })));
          } catch (e) { resolve([]); }
        }
      );
    });
  }

  async killApp(pid) {
    const numPid = parseInt(pid, 10);
    if (!Number.isInteger(numPid) || numPid <= 0) return;
    execFile('taskkill.exe', ['/PID', String(numPid), '/F'], { windowsHide: true }, () => {});
  }

  // ─── Helper ─────────────────────────────────────────────────────
  _psExec(cmd) {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 5000, windowsHide: true }, () => {});
    } catch (e) {
      console.error('[MoodLink] PS exec error:', e.message);
    }
  }

  setScreenResolution(width, height) {
    this.screenWidth = width;
    this.screenHeight = height;
  }

  // ─── Bluetooth COM Bridge Methods ───────────────────────────────
  async getBluetoothComPorts() {
    return new Promise((resolve) => {
      const cmd = `
$ports = @(Get-CimInstance Win32_SerialPort -ErrorAction SilentlyContinue)
if ($ports.Count -eq 0) { $ports = @(Get-WmiObject Win32_SerialPort -ErrorAction SilentlyContinue) }
$ports | Select-Object DeviceID, Description | ConvertTo-Json -Compress
`;
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { timeout: 5000, windowsHide: true },
        (err, stdout) => {
          if (err || !stdout || !stdout.trim()) return resolve([]);
          try {
            const parsed = JSON.parse(stdout.trim());
            const ports = Array.isArray(parsed) ? parsed : [parsed];
            resolve(
              ports
                .filter(p => p && p.DeviceID && String(p.Description || '').toLowerCase().includes('bluetooth'))
                .map(p => p.DeviceID)
            );
          } catch (e) { resolve([]); }
        }
      );
    });
  }

  connectBluetoothBridge(port, onDataCallback) {
    if (this.btProcess) {
      try { this.btProcess.kill(); } catch (e) {}
      this.btProcess = null;
    }
    const exeFile = resolveRuntimeBinary('bt-serial.exe');
    if (fs.existsSync(exeFile)) {
      this.btProcess = spawn(exeFile, [port], { windowsHide: true });
      this.btProcess.stdout.on('data', (d) => {
        const lines = d.toString('utf8').split('\n');
        for (const raw of lines) {
          const text = raw.trim();
          if (text && text !== 'READY') onDataCallback(text);
        }
      });
      this.btProcess.stderr.on('data', (d) => {
        const err = d.toString('utf8').trim();
        if (err) console.warn('[MoodLink BT]', err);
      });
      return true;
    }
    return false;
  }

  sendBluetoothData(event, payload) {
    if (this.btProcess && !this.btProcess.killed && this.btProcess.stdin && this.btProcess.stdin.writable) {
      try {
        const line = JSON.stringify({ event, payload }) + '\n';
        this.btProcess.stdin.write(line);
      } catch (e) {}
    }
  }

  dispose() {
    this.disposed = true;
    this.mouseReady = false;
    this._flushWaiters(new Error('SystemControl disposed'));

    if (this.mouseProcess && !this.mouseProcess.killed) {
      try {
        if (this.mouseProcess.stdin && this.mouseProcess.stdin.writable) {
          this.mouseProcess.stdin.write('exit\n');
        }
      } catch (e) {}
      try { this.mouseProcess.kill(); } catch (e) {}
      this.mouseProcess = null;
    }

    if (this.btProcess && !this.btProcess.killed) {
      try { this.btProcess.kill(); } catch (e) {}
      this.btProcess = null;
    }
  }
}

module.exports = SystemControl;
