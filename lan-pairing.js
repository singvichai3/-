const os = require('os');

const APP_ID = 'rab-lem-rot-tro';
const DISCOVERY_PORT = 39731;
const DISCOVERY_MULTICAST_ADDR = '239.255.77.31';
const DEFAULT_HTTP_PORT = 39730;
const DISCOVERY_REQUEST = 'DISCOVER_MAIN';
const DISCOVERY_RESPONSE = 'MAIN_HERE';

const VIRTUAL_INTERFACE_PATTERN = /vethernet|hyper-v|wsl|docker|vmware|virtualbox|vbox|loopback|tailscale|zerotier|hamachi|npcap|tunnel|teredo|isatap|\btun\b|\btap\b/i;

function normalizeRoomCode(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(digits)) {
    throw new Error('รหัสห้องต้องเป็นตัวเลข 6 หลัก');
  }
  return digits;
}

function generateRoomCode() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function isPrivateIpv4(address) {
  const text = String(address || '').trim();
  return /^10\./.test(text)
    || /^192\.168\./.test(text)
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(text);
}

function isVirtualInterfaceName(name) {
  return VIRTUAL_INTERFACE_PATTERN.test(String(name || ''));
}

function scoreIpv4Interface(name, address) {
  const text = String(address || '').trim();
  const virtual = isVirtualInterfaceName(name);
  let score = 0;
  if (isPrivateIpv4(text)) score += 100;
  if (!virtual) score += 50;
  if (/^192\.168\./.test(text) && !/^192\.168\.56\./.test(text)) score += 20;
  else if (/^10\./.test(text)) score += 15;
  else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(text)) score += 5;
  if (/wi-?fi|wlan|ethernet|lan/i.test(String(name || ''))) score += 10;
  return score;
}

function getPrivateIpv4Addresses(networkInterfaces = os.networkInterfaces()) {
  const addresses = [];
  Object.entries(networkInterfaces || {}).forEach(([name, items]) => {
    (items || []).forEach((item) => {
      if (!item || item.internal) return;
      if (item.family !== 'IPv4' && item.family !== 4) return;
      const address = String(item.address || '').trim();
      if (!address) return;
      const virtual = isVirtualInterfaceName(name);
      const score = scoreIpv4Interface(name, address);
      addresses.push({
        name,
        address,
        netmask: String(item.netmask || '').trim(),
        virtual,
        score,
        recommended: isPrivateIpv4(address) && !virtual
      });
    });
  });
  return addresses.sort((left, right) => right.score - left.score);
}


function ipv4ToInt(address) {
  const parts = String(address || '').split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return parts.reduce((acc, part) => ((acc << 8) | part) >>> 0, 0) >>> 0;
}

function intToIpv4(value) {
  const n = Number(value) >>> 0;
  return [24, 16, 8, 0].map((shift) => String((n >>> shift) & 255)).join('.');
}

function getInterfaceBroadcastAddress(item) {
  const addressInt = ipv4ToInt(item?.address);
  const netmaskInt = ipv4ToInt(item?.netmask);
  if (addressInt === null || netmaskInt === null) return null;
  const broadcastInt = (addressInt | (~netmaskInt >>> 0)) >>> 0;
  const broadcast = intToIpv4(broadcastInt);
  if (broadcast === '0.0.0.0' || broadcast === '255.255.255.255') return null;
  return broadcast;
}

function getDiscoveryBroadcastAddresses(networkInterfaces = os.networkInterfaces()) {
  const addresses = new Set(['255.255.255.255']);
  Object.values(networkInterfaces || {}).forEach((items) => {
    (items || []).forEach((item) => {
      if (!item || item.internal || (item.family !== 'IPv4' && item.family !== 4)) return;
      const broadcast = getInterfaceBroadcastAddress(item);
      if (broadcast) addresses.add(broadcast);
    });
  });
  return Array.from(addresses);
}

function getSubnetScanHosts(networkInterfaces = os.networkInterfaces(), { maxSubnets = 3 } = {}) {
  const interfaces = getPrivateIpv4Addresses(networkInterfaces)
    .filter((item) => isPrivateIpv4(item.address));
  const seenPrefixes = new Set();
  const hosts = [];

  for (const iface of interfaces) {
    if (seenPrefixes.size >= maxSubnets) break;
    const parts = iface.address.split('.');
    if (parts.length !== 4) continue;
    const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
    if (seenPrefixes.has(prefix)) continue;
    seenPrefixes.add(prefix);
    const selfLastOctet = Number(parts[3]);
    for (let octet = 1; octet <= 254; octet += 1) {
      if (octet === selfLastOctet) continue;
      hosts.push(`${prefix}.${octet}`);
    }
  }

  return hosts;
}

function buildDiscoveryRequest(roomCode) {
  return JSON.stringify({
    app: APP_ID,
    type: DISCOVERY_REQUEST,
    roomCode: normalizeRoomCode(roomCode)
  });
}

function buildDiscoveryResponse({ roomCode, port = DEFAULT_HTTP_PORT, host = '', addresses = [], name = os.hostname(), version = '' }) {
  const safeAddresses = Array.isArray(addresses)
    ? addresses.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 8)
    : [];
  return JSON.stringify({
    app: APP_ID,
    type: DISCOVERY_RESPONSE,
    roomCode: normalizeRoomCode(roomCode),
    host: String(host || ''),
    addresses: safeAddresses,
    port: Number(port || DEFAULT_HTTP_PORT),
    name: String(name || os.hostname()),
    version: String(version || '')
  });
}

function parseDiscoveryMessage(buffer) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer || ''));
  } catch {
    return null;
  }

  if (!parsed || parsed.app !== APP_ID) return null;
  if (![DISCOVERY_REQUEST, DISCOVERY_RESPONSE].includes(parsed.type)) return null;

  try {
    parsed.roomCode = normalizeRoomCode(parsed.roomCode);
  } catch {
    return null;
  }

  if (parsed.type === DISCOVERY_RESPONSE) {
    parsed.port = Number(parsed.port || DEFAULT_HTTP_PORT);
    parsed.host = String(parsed.host || '');
    parsed.addresses = Array.isArray(parsed.addresses)
      ? parsed.addresses.map((item) => String(item || '').trim()).filter(Boolean)
      : [];
    parsed.name = String(parsed.name || '');
    parsed.version = String(parsed.version || '');
  }

  return parsed;
}

module.exports = {
  APP_ID,
  DISCOVERY_PORT,
  DISCOVERY_MULTICAST_ADDR,
  DEFAULT_HTTP_PORT,
  DISCOVERY_REQUEST,
  DISCOVERY_RESPONSE,
  normalizeRoomCode,
  generateRoomCode,
  isPrivateIpv4,
  isVirtualInterfaceName,
  getPrivateIpv4Addresses,
  getDiscoveryBroadcastAddresses,
  getSubnetScanHosts,
  buildDiscoveryRequest,
  buildDiscoveryResponse,
  parseDiscoveryMessage
};
