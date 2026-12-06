/**
 * MoodLink Smart Networking & Windows Firewall Diagnostics
 * Ranks physical LAN adapters (Wi-Fi / Ethernet) above virtual/tunnel adapters
 * (WSL, Hyper-V, VirtualBox, Docker, VPN, APIPA) and manages firewall checks.
 */
const os = require('os');
const { execFile } = require('child_process');

const VIRTUAL_NAME_REGEX = /vethernet|wsl|hyper-v|virtualbox|vbox|vmware|vmnet|docker|tailscale|zerotier|hamachi|nordlynx|wireguard|openvpn|wintun|tap-|tun\b|bluetooth|loopback|isatap|teredo|npcap|host-only|pseudo|default switch/i;
const WIFI_NAME_REGEX = /wi-?fi|wlan|wireless/i;
const ETHERNET_NAME_REGEX = /ethernet|local area connection/i;

let preferredIPOverride = null;

function ipToInt(ip) {
  const parts = String(ip || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) {
    return null;
  }
  return (((parts[0] << 24) >>> 0) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function intToIp(num) {
  return [
    (num >>> 24) & 255,
    (num >>> 16) & 255,
    (num >>> 8) & 255,
    num & 255
  ].join('.');
}

function computeBroadcast(ip, netmask) {
  const ipInt = ipToInt(ip);
  const maskInt = ipToInt(netmask);
  if (ipInt === null || maskInt === null) return '255.255.255.255';
  const bcast = ((ipInt & maskInt) | (~maskInt >>> 0)) >>> 0;
  return intToIp(bcast);
}

function isRFC1918(ip) {
  if (!ip) return false;
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('10.')) return true;
  const parts = ip.split('.').map(Number);
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

function isAPIPA(ip) {
  return Boolean(ip && ip.startsWith('169.254.'));
}

function isCGNAT(ip) {
  const parts = String(ip || '').split('.').map(Number);
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isVirtualBoxHostOnly(ip) {
  return Boolean(ip && ip.startsWith('192.168.56.'));
}

function scoreInterface(name, address) {
  let score = 0;
  const isVirtualName = VIRTUAL_NAME_REGEX.test(name || '');
  const isWifi = WIFI_NAME_REGEX.test(name || '');
  const isEthernet = ETHERNET_NAME_REGEX.test(name || '');

  if (isRFC1918(address)) {
    score += 50;
    if (address.startsWith('192.168.')) score += 15;
  }

  if (isVirtualName) {
    score -= 250;
  } else if (isWifi) {
    score += 100;
  } else if (isEthernet) {
    score += 90;
  }

  if (isVirtualBoxHostOnly(address)) score -= 200;
  if (isAPIPA(address)) score -= 300;
  if (isCGNAT(address)) score -= 120;

  return score;
}

function listCandidateInterfaces(osIfaces) {
  const ifaces = osIfaces || os.networkInterfaces();
  const candidates = [];

  for (const name of Object.keys(ifaces)) {
    const entries = ifaces[name] || [];
    for (const entry of entries) {
      const isIPv4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isIPv4 || entry.internal) continue;

      const score = scoreInterface(name, entry.address);
      const isVirtual = VIRTUAL_NAME_REGEX.test(name) || isVirtualBoxHostOnly(entry.address) || isAPIPA(entry.address);
      candidates.push({
        name,
        address: entry.address,
        netmask: entry.netmask || '255.255.255.0',
        broadcast: computeBroadcast(entry.address, entry.netmask || '255.255.255.0'),
        score,
        isVirtual,
        recommended: false
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.name.localeCompare(b.name);
  });

  if (candidates.length > 0 && candidates[0].score > 0) {
    candidates[0].recommended = true;
  }

  return candidates;
}

function getPreferredIP(osIfaces) {
  const candidates = listCandidateInterfaces(osIfaces);
  if (preferredIPOverride) {
    const match = candidates.find(c => c.address === preferredIPOverride);
    if (match) return match.address;
  }
  return candidates.length > 0 ? candidates[0].address : '127.0.0.1';
}

function setPreferredIP(ip, osIfaces) {
  if (!ip || ip === 'auto') {
    preferredIPOverride = null;
    return { ok: true, ip: getPreferredIP(osIfaces), override: false };
  }
  const candidates = listCandidateInterfaces(osIfaces);
  const match = candidates.find(c => c.address === ip);
  if (!match) {
    return { ok: false, error: 'Selected IP is not an active interface on this PC', ip: getPreferredIP(osIfaces) };
  }
  preferredIPOverride = match.address;
  return { ok: true, ip: match.address, override: true };
}

function getBroadcastAddresses(osIfaces) {
  const candidates = listCandidateInterfaces(osIfaces);
  const set = new Set();

  for (const c of candidates) {
    if (!c.isVirtual && c.broadcast) {
      set.add(c.broadcast);
    }
  }
  set.add('255.255.255.255');
  return Array.from(set);
}

function checkFirewallStatus(tcpPort = 3847, udpPort = 3848) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve({
        checked: false,
        profile: 'N/A',
        tcpRuleOk: true,
        udpRuleOk: true,
        ok: true,
        warning: null
      });
    }

    const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$profiles = @(Get-NetConnectionProfile | Select-Object -ExpandProperty NetworkCategory)
$profileName = if ($profiles -contains 'Public') { 'Public' } elseif ($profiles -contains 'Private') { 'Private' } elseif ($profiles -contains 'DomainAuthenticated') { 'Domain' } else { 'Unknown' }
$rules = @(Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow)
$tcpOk = $false
$udpOk = $false
foreach ($r in $rules) {
  if ($r.DisplayName -like 'MoodLink*') {
    $pf = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $r
    if ($pf.Protocol -eq 'TCP' -and ($pf.LocalPort -eq '${tcpPort}' -or $pf.LocalPort -eq 'Any')) { $tcpOk = $true }
    if ($pf.Protocol -eq 'UDP' -and ($pf.LocalPort -eq '${udpPort}' -or $pf.LocalPort -eq 'Any')) { $udpOk = $true }
  }
}
[PSCustomObject]@{ profile = $profileName; tcpRuleOk = $tcpOk; udpRuleOk = $udpOk } | ConvertTo-Json -Compress
`;

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { timeout: 5000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          return resolve({
            checked: false,
            profile: 'Unknown',
            tcpRuleOk: false,
            udpRuleOk: false,
            ok: false,
            warning: 'Could not query Windows Firewall status.'
          });
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          const ok = Boolean(parsed.tcpRuleOk && parsed.udpRuleOk);
          let warning = null;
          if (!ok && parsed.profile === 'Public') {
            warning = 'Network is set to Public and MoodLink firewall rules are missing — your phone may be blocked.';
          } else if (!ok) {
            warning = 'MoodLink Windows Firewall rules are not configured yet.';
          }
          resolve({
            checked: true,
            profile: parsed.profile || 'Unknown',
            tcpRuleOk: Boolean(parsed.tcpRuleOk),
            udpRuleOk: Boolean(parsed.udpRuleOk),
            ok,
            warning
          });
        } catch (e) {
          resolve({
            checked: false,
            profile: 'Unknown',
            tcpRuleOk: false,
            udpRuleOk: false,
            ok: false,
            warning: 'Failed to parse firewall check result.'
          });
        }
      }
    );
  });
}

function requestFirewallFix(tcpPort = 3847, udpPort = 3848) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve({ ok: true, message: 'Not required on non-Windows platforms.' });
    }

    const innerCommands = [
      `Get-NetFirewallRule -DisplayName 'MoodLink Server (TCP)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue`,
      `Get-NetFirewallRule -DisplayName 'MoodLink Discovery (UDP)' -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue`,
      `New-NetFirewallRule -DisplayName 'MoodLink Server (TCP)' -Direction Inbound -Protocol TCP -LocalPort ${Number(tcpPort)} -Action Allow -Profile Any | Out-Null`,
      `New-NetFirewallRule -DisplayName 'MoodLink Discovery (UDP)' -Direction Inbound -Protocol UDP -LocalPort ${Number(udpPort)} -Action Allow -Profile Any | Out-Null`
    ].join('; ');

    const encodedInner = Buffer.from(innerCommands, 'utf16le').toString('base64');
    const launcher = `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-EncodedCommand','${encodedInner}'`;

    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', launcher],
      { timeout: 30000, windowsHide: true },
      (err) => {
        if (err) {
          return resolve({ ok: false, error: 'Firewall setup was canceled or failed. Try running scripts/setup-firewall.bat as Administrator.' });
        }
        resolve({ ok: true, message: `Firewall rules added for TCP ${tcpPort} and UDP ${udpPort}.` });
      }
    );
  });
}

module.exports = {
  computeBroadcast,
  scoreInterface,
  listCandidateInterfaces,
  getPreferredIP,
  setPreferredIP,
  getBroadcastAddresses,
  checkFirewallStatus,
  requestFirewallFix
};

