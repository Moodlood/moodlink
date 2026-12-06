const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const network = require('../desktop/server/network');
const runtimePaths = require('../desktop/server/runtime-paths');

// ─── 1. Smart Network Adapter Selection Tests ───────────────────────────
test('network: prefers Wi-Fi/Ethernet LAN over WSL, Hyper-V, VirtualBox, Tailscale, and APIPA', () => {
  const mockIfaces = {
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.28.144.1', netmask: '255.255.240.0' }],
    'VirtualBox Host-Only Network': [{ family: 'IPv4', internal: false, address: '192.168.56.1', netmask: '255.255.255.0' }],
    'Tailscale': [{ family: 'IPv4', internal: false, address: '100.88.12.4', netmask: '255.192.0.0' }],
    'Local Area Connection* 10': [{ family: 'IPv4', internal: false, address: '169.254.11.22', netmask: '255.255.0.0' }],
    'Loopback Pseudo-Interface 1': [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }],
    'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.42', netmask: '255.255.255.0' }],
    'Ethernet': [{ family: 'IPv4', internal: false, address: '10.0.0.15', netmask: '255.255.255.0' }]
  };

  const ranked = network.listCandidateInterfaces(mockIfaces);
  assert.equal(ranked[0].address, '192.168.1.42');
  assert.equal(ranked[0].name, 'Wi-Fi');
  assert.equal(ranked[0].recommended, true);
  assert.equal(ranked[0].isVirtual, false);
  assert.equal(ranked[0].broadcast, '192.168.1.255');

  assert.equal(ranked[1].address, '10.0.0.15');
  assert.equal(ranked[1].name, 'Ethernet');

  assert.equal(network.getPreferredIP(mockIfaces), '192.168.1.42');

  const broadcasts = network.getBroadcastAddresses(mockIfaces);
  assert.ok(broadcasts.includes('192.168.1.255'));
  assert.ok(broadcasts.includes('10.0.0.255'));
  assert.ok(broadcasts.includes('255.255.255.255'));
  assert.ok(!broadcasts.includes('192.168.56.255'));
});

test('network: computeBroadcast handles /24 and /20 subnets accurately', () => {
  assert.equal(network.computeBroadcast('192.168.1.42', '255.255.255.0'), '192.168.1.255');
  assert.equal(network.computeBroadcast('172.28.144.1', '255.255.240.0'), '172.28.159.255');
  assert.equal(network.computeBroadcast('10.10.5.7', '255.255.0.0'), '10.10.255.255');
});

test('network: setPreferredIP allows switching and resetting to auto', () => {
  const mockIfaces = {
    'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.42', netmask: '255.255.255.0' }],
    'Ethernet': [{ family: 'IPv4', internal: false, address: '10.0.0.15', netmask: '255.255.255.0' }]
  };

  const setRes = network.setPreferredIP('10.0.0.15', mockIfaces);
  assert.equal(setRes.ok, true);
  assert.equal(network.getPreferredIP(mockIfaces), '10.0.0.15');

  const invalidRes = network.setPreferredIP('192.0.2.99', mockIfaces);
  assert.equal(invalidRes.ok, false);

  const resetRes = network.setPreferredIP('auto', mockIfaces);
  assert.equal(resetRes.ok, true);
  assert.equal(network.getPreferredIP(mockIfaces), '192.168.1.42');
});

// ─── 2. Runtime Paths & Hash-Checked Sync Tests ─────────────────────────
test('runtime-paths: syncFile copies when missing, skips when identical, updates when changed', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moodlink-test-'));
  try {
    const src = path.join(tmpRoot, 'src.bin');
    const dest = path.join(tmpRoot, 'dest', 'dst.bin');

    fs.writeFileSync(src, 'hello-v1');
    const first = runtimePaths.syncFile(src, dest);
    assert.equal(first.copied, true);
    assert.equal(first.exists, true);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'hello-v1');

    const second = runtimePaths.syncFile(src, dest);
    assert.equal(second.copied, false);
    assert.equal(second.upToDate, true);

    fs.writeFileSync(src, 'hello-v2-updated');
    const third = runtimePaths.syncFile(src, dest);
    assert.equal(third.copied, true);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'hello-v2-updated');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ─── 3. Pre-compiled Native Helper Smoke Test (Windows) ─────────────────
test('native mouse.exe: responds to ping and vol_get via Core Audio without PowerShell', { skip: process.platform !== 'win32' }, async () => {
  const mouseExe = path.join(__dirname, '..', 'desktop', 'server', 'bin', 'mouse.exe');
  assert.ok(fs.existsSync(mouseExe), `Expected pre-compiled mouse.exe at ${mouseExe}`);

  const lines = await new Promise((resolve, reject) => {
    const proc = spawn(mouseExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const received = [];
    let buf = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch (e) {}
      reject(new Error(`mouse.exe timed out. Received so far: ${JSON.stringify(received)}`));
    }, 4000);

    proc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) received.push(line);
        if (received.length >= 2) {
          clearTimeout(timer);
          proc.stdin.write('exit\n');
          resolve(received);
        }
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    proc.stdin.write('ping\n');
    proc.stdin.write('vol_get\n');
  });

  assert.equal(lines[0], 'PONG');
  assert.match(lines[1], /^VOL \d{1,3} [01]$/);
});

// ─── 4. Server HTTP & Existing-APK Socket.IO Integration Tests ──────────
test('server: HTTP endpoints, actual bound port in QR, diagnostics, and APK-compatible Socket.IO events', async () => {
  const serverModule = require('../desktop/server/index');
  const httpServer = await serverModule.startServer(0, { enableUdp: false });
  const port = httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1) /health reports actual bound port
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.name, 'MoodLink');
    assert.equal(health.port, port);

    // 2) /api/qrcode reports actual bound port & interfaces list
    const qrRes = await fetch(`${baseUrl}/api/qrcode`);
    assert.equal(qrRes.status, 200);
    const qr = await qrRes.json();
    assert.equal(qr.port, port);
    assert.match(qr.code, /^\d{6}$/);
    assert.ok(qr.qr.startsWith('data:image/png;base64,'));
    assert.ok(Array.isArray(qr.interfaces));

    // 3) /api/diagnostics reports driver health & firewall structure
    const diagRes = await fetch(`${baseUrl}/api/diagnostics`);
    assert.equal(diagRes.status, 200);
    const diag = await diagRes.json();
    assert.equal(diag.port, port);
    assert.ok(diag.drivers);
    assert.equal(typeof diag.drivers.soundVolumeView, 'boolean');
    assert.ok(diag.firewall);

    // 4) /api/focus emits window:focus event
    let focused = false;
    const focusHandler = () => { focused = true; };
    serverModule.serverEvents.once('window:focus', focusHandler);
    const focusRes = await fetch(`${baseUrl}/api/focus`, { method: 'POST' });
    assert.equal(focusRes.status, 200);
    assert.equal(focused, true);

    // 5) Socket.IO Engine.IO v4 polling test: pair:request + laser:ink + foreground string + clipboard dual fields
    const openRes = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`);
    const openText = await openRes.text();
    const openJson = JSON.parse(openText.slice(1)); // strip leading '0'
    const sid = openJson.sid;
    assert.ok(sid);

    // Connect default namespace
    await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: '40'
    });
    // Drain connect ack
    await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`);

    // Send pair:request with valid code
    await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: `42${JSON.stringify(['pair:request', { code: qr.code, deviceName: 'TestPhone', deviceType: 'phone' }])}`
    });

    const pairPoll = await (await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`)).text();
    assert.ok(pairPoll.includes('pair:success'), `Expected pair:success in: ${pairPoll}`);

    // Test laser:ink forwarding
    let receivedInk = null;
    serverModule.serverEvents.once('laser_ink', (d) => { receivedInk = d; });
    await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: `42${JSON.stringify(['laser:ink', { cmd: 'point', rx: 0.5, ry: 0.5, isNew: true, color: 1 }])}`
    });
    assert.ok(receivedInk);
    assert.equal(receivedInk.cmd, 'point');

    // Test app:foreground:changed emits plain string (required by existing Android APK)
    serverModule.serverEvents.emit('app:foreground:changed', 'code');
    const fgPoll = await (await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${sid}`)).text();
    assert.ok(fgPoll.includes('["system:foreground:changed","code"]'), `Expected plain string appName in: ${fgPoll}`);
  } finally {
    serverModule.stopServer();
    serverModule.systemControl.dispose();
  }
});

