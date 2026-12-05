const dgram = require('dgram');
const { signLanRequest } = require('./lan-security');
const {
  APP_ID,
  DISCOVERY_PORT,
  DISCOVERY_MULTICAST_ADDR,
  DEFAULT_HTTP_PORT,
  normalizeRoomCode,
  buildDiscoveryRequest,
  getPrivateIpv4Addresses,
  getDiscoveryBroadcastAddresses,
  getSubnetScanHosts,
  parseDiscoveryMessage,
  DISCOVERY_RESPONSE
} = require('./lan-pairing');

function normalizePort(port) {
  const value = Number(port || DEFAULT_HTTP_PORT);
  if (!Number.isInteger(value) || value < 1 || value > 65535) return DEFAULT_HTTP_PORT;
  return value;
}

function makeHttpError(payload, fallbackMessage, status) {
  const error = new Error(payload?.error || fallbackMessage);
  error.status = status;
  error.blocked = Boolean(payload?.blocked);
  return error;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const externalSignal = options.signal;
  let abortedExternally = false;
  const onExternalAbort = () => {
    abortedExternally = true;
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError' && !abortedExternally) {
      const timeoutError = new Error('เชื่อมต่อเครื่องหลักหมดเวลา (timeout)');
      timeoutError.code = 'ETIMEDOUT';
      timeoutError.isNetworkError = true;
      throw timeoutError;
    }
    if (!abortedExternally) error.isNetworkError = true;
    throw error;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

function discoverByUdp(roomCode, { timeoutMs = 3000, discoveryPort = DISCOVERY_PORT, broadcastAddresses } = {}) {
  const normalizedRoomCode = normalizeRoomCode(roomCode);
  return new Promise((resolve, reject) => {
    const request = Buffer.from(buildDiscoveryRequest(normalizedRoomCode));
    const customTargets = Array.isArray(broadcastAddresses) && broadcastAddresses.length > 0;
    const targets = Array.from(new Set([
      ...(customTargets ? broadcastAddresses : getDiscoveryBroadcastAddresses()),
      ...(!customTargets ? [DISCOVERY_MULTICAST_ADDR] : [])
    ]));
    const sockets = [];
    let done = false;
    let attempts = 0;
    let attemptTimer = null;
    let lastSendError = null;

    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(attemptTimer);
      for (const sock of sockets) {
        try { sock.close(); } catch { /* ignore */ }
      }
      if (error) reject(error);
      else resolve(result);
    };

    const sendBurstOnSocket = (sock, sockTargets) => {
      for (const target of sockTargets) {
        sock.send(request, 0, request.length, discoveryPort, target, (error) => {
          if (error) lastSendError = error;
        });
      }
    };

    const sendDiscoveryBurst = () => {
      if (done) return;
      attempts += 1;
      for (const entry of sockets) {
        if (entry._ready) sendBurstOnSocket(entry, entry._targets);
      }
      if (attempts < 4) attemptTimer = setTimeout(sendDiscoveryBurst, 550);
    };

    const attachSocket = (bindAddress, sockTargets) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock._ready = false;
      sock._targets = sockTargets;
      sockets.push(sock);

      sock.on('error', (error) => {
        lastSendError = error;
        // Only fail immediately if this is the sole wildcard socket
        if (!bindAddress && sockets.length === 1) finish(error);
      });
      sock.on('message', (message, rinfo) => {
        const parsed = parseDiscoveryMessage(message);
        if (!parsed || parsed.type !== DISCOVERY_RESPONSE) return;
        if (parsed.roomCode !== normalizedRoomCode) return;
        finish(null, {
          host: parsed.host || rinfo.address,
          addresses: parsed.addresses || [],
          port: normalizePort(parsed.port || DEFAULT_HTTP_PORT),
          name: parsed.name || 'เครื่องหลัก',
          roomCode: normalizedRoomCode,
          version: parsed.version || '',
          discoveredVia: 'udp'
        });
      });

      const onBind = () => {
        sock._ready = true;
        try { sock.setBroadcast(true); } catch { /* ignore */ }
        if (bindAddress) {
          try { sock.setMulticastInterface(bindAddress); } catch { /* ignore */ }
        }
        sendBurstOnSocket(sock, sockTargets);
      };

      if (bindAddress) sock.bind(0, bindAddress, onBind);
      else sock.bind(onBind);
    };

    const timer = setTimeout(() => {
      const detail = targets.length ? ` (ลองส่งไป: ${targets.join(', ')})` : '';
      finish(lastSendError || new Error(`ไม่พบเครื่องหลักในวง LAN เดียวกัน${detail}`));
    }, timeoutMs);

    // Primary wildcard socket
    attachSocket(null, targets);

    // Per-interface sockets so Windows with multiple NICs/VPNs broadcasts on every real LAN adapter
    if (!customTargets) {
      const interfaces = getPrivateIpv4Addresses().filter((item) => item.recommended);
      for (const iface of interfaces.slice(0, 4)) {
        attachSocket(iface.address, targets);
      }
    }

    attemptTimer = setTimeout(sendDiscoveryBurst, 550);
  });
}

async function scanSubnetForMain(roomCode, {
  httpPort = DEFAULT_HTTP_PORT,
  clientName = 'เครื่องรอง',
  clientId = '',
  hosts,
  perHostTimeoutMs = 650,
  concurrency = 64
} = {}) {
  const normalizedRoomCode = normalizeRoomCode(roomCode);
  const safePort = normalizePort(httpPort);
  const scanHosts = Array.isArray(hosts) ? hosts : getSubnetScanHosts();
  if (scanHosts.length === 0) {
    throw new Error('ไม่พบเครือข่าย LAN สำหรับสแกนหาเครื่องหลัก');
  }

  const scanController = new AbortController();
  let cursor = 0;
  let found = null;
  let wrongRoomMatch = null;
  let blockedError = null;

  const probeHost = async (host) => {
    if (found || blockedError || scanController.signal.aborted) return;
    try {
      const result = await healthCheck({
        host,
        port: safePort,
        roomCode: normalizedRoomCode,
        clientName,
        clientId,
        timeoutMs: perHostTimeoutMs,
        signal: scanController.signal
      });
      if (result && result.app === APP_ID && result.role === 'main') {
        if (result.roomCode === normalizedRoomCode) {
          found = {
            host,
            port: normalizePort(result.port || safePort),
            name: result.name || 'เครื่องหลัก',
            roomCode: normalizedRoomCode,
            version: result.version || '',
            discoveredVia: 'subnet-scan'
          };
          scanController.abort();
        } else if (!wrongRoomMatch) {
          wrongRoomMatch = { host, name: result.name || 'เครื่องหลัก' };
        }
      }
    } catch (error) {
      if (error?.blocked && !blockedError) {
        blockedError = error;
        scanController.abort();
      }
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), scanHosts.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < scanHosts.length && !found && !blockedError && !scanController.signal.aborted) {
      const host = scanHosts[cursor];
      cursor += 1;
      await probeHost(host);
    }
  }));

  if (blockedError) throw blockedError;
  if (found) return found;
  if (wrongRoomMatch) {
    const error = new Error(`เจอเครื่องหลักที่ ${wrongRoomMatch.host} (${wrongRoomMatch.name}) แต่รหัสห้องไม่ตรงกัน กรุณาตรวจรหัสห้อง 6 หลัก`);
    error.wrongRoomCode = true;
    throw error;
  }
  throw new Error('ไม่พบเครื่องหลักในวง LAN เดียวกัน (ลองทั้ง UDP และสแกน IP แล้ว)');
}

async function findMainByRoomCode(roomCode, options = {}) {
  const {
    timeoutMs = 4500,
    httpPort = DEFAULT_HTTP_PORT,
    clientName = 'เครื่องรอง',
    clientId = '',
    enableSubnetScan = !Array.isArray(options.broadcastAddresses),
    scanHosts
  } = options;

  const udpTimeoutMs = enableSubnetScan ? Math.min(Number(timeoutMs || 4500), 2600) : Number(timeoutMs || 4500);
  try {
    return await discoverByUdp(roomCode, { ...options, timeoutMs: udpTimeoutMs });
  } catch (udpError) {
    if (!enableSubnetScan) throw udpError;
    return await scanSubnetForMain(roomCode, {
      httpPort,
      clientName,
      clientId,
      hosts: scanHosts
    });
  }
}

async function submitIntakeBatch({ host, port = DEFAULT_HTTP_PORT, roomCode, rows, printableRows, clientName, clientId, batchSize = 500, timeoutMs = 30000 }) {
  const normalizedRoomCode = normalizeRoomCode(roomCode);
  if (!host) throw new Error('ยังไม่ได้เชื่อมต่อเครื่องหลัก');
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('ไม่มีรายการสำหรับบันทึก');

  const safeClientId = String(clientId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  const body = JSON.stringify({ rows, printableRows, clientName, clientId: safeClientId, batchSize });
  const hmacHeaders = signLanRequest({
    method: 'POST',
    path: '/api/intake-batches',
    body,
    roomCode: normalizedRoomCode,
    clientId: safeClientId
  });
  const response = await fetchWithTimeout(`http://${host}:${normalizePort(port)}/api/intake-batches`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Room-Code': normalizedRoomCode,
      'X-Client-Name': encodeURIComponent(String(clientName || 'เครื่องรอง').slice(0, 80)),
      'X-Client-Id': encodeURIComponent(safeClientId),
      ...hmacHeaders
    },
    body
  }, timeoutMs);

  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!payload || typeof payload !== 'object') {
    throw makeHttpError(null, `เครื่องหลักตอบกลับไม่ถูกต้อง (${response.status})`, response.status);
  }
  if (!response.ok || payload?.ok === false) {
    throw makeHttpError(payload, `บันทึกเข้าเครื่องหลักไม่สำเร็จ (${response.status})`, response.status);
  }
  if (!Number.isFinite(Number(payload.imported)) || !Number.isFinite(Number(payload.skipped))) {
    throw makeHttpError(null, 'เครื่องหลักตอบกลับไม่ครบถ้วนหลังบันทึก', response.status);
  }
  return payload;
}

async function healthCheck({ host, port = DEFAULT_HTTP_PORT, roomCode = '', clientName = 'เครื่องรอง', clientId = '', timeoutMs = 5000, signal } = {}) {
  if (!host) throw new Error('ยังไม่ได้ระบุเครื่องหลัก');
  const headers = {};
  if (roomCode) {
    const normalizedRoomCode = normalizeRoomCode(roomCode);
    const safeClientId = String(clientId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    headers['X-Room-Code'] = normalizedRoomCode;
    headers['X-Client-Name'] = encodeURIComponent(String(clientName || 'เครื่องรอง').slice(0, 80));
    headers['X-Client-Id'] = encodeURIComponent(safeClientId);
    Object.assign(headers, signLanRequest({ method: 'GET', path: '/api/health', body: '', roomCode: normalizedRoomCode, clientId: safeClientId }));
  }
  const response = await fetchWithTimeout(`http://${host}:${normalizePort(port)}/api/health`, {
    cache: 'no-store',
    headers,
    signal
  }, timeoutMs);
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!payload || typeof payload !== 'object') {
    throw makeHttpError(null, `เครื่องหลักตอบกลับไม่ถูกต้อง (${response.status})`, response.status);
  }
  if (!response.ok || payload?.ok === false) {
    throw makeHttpError(payload, 'เครื่องหลักไม่พร้อมใช้งาน', response.status);
  }
  return payload;
}

module.exports = {
  discoverByUdp,
  scanSubnetForMain,
  findMainByRoomCode,
  submitIntakeBatch,
  healthCheck
};
