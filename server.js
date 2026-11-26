'use strict';
/**
 * LocalCall — two-person video call + peer-to-peer file drop.
 *
 * Zero dependencies: only Node's built-in modules. Nothing is fetched from
 * the internet at runtime — no npm packages, no CDN, no third-party STUN/TURN.
 *
 * The server does three jobs and nothing else:
 *   1. serves the static client (public/)
 *   2. relays signalling messages between the two peers over SSE + POST
 *   3. optionally answers STUN binding requests itself (STUN=1), so NAT
 *      traversal does not need anybody else's server
 *
 * Media and files never touch this process: they flow peer to peer.
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dgram = require('node:dgram');
const crypto = require('node:crypto');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 512 * 1024; // a signalling message is tiny
const ROOM_LIMIT = 2;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

// Strict same-origin policy: the browser itself then proves the app talks to
// nothing but this server.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const BASE_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(self), microphone=(self), display-capture=(self)',
};

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    ...BASE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath;
  // Resolve inside PUBLIC_DIR only — no path traversal.
  const target = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!target.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'forbidden' });

  fs.readFile(target, (err, buf) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, {
      ...BASE_HEADERS,
      'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

/**
 * Room registry. A room holds at most two peers, each identified by a random
 * client-generated id and holding one open SSE stream.
 */
function createRooms() {
  const rooms = new Map(); // roomId -> Map(peerId -> { res, heartbeat, joinedAt })

  function room(roomId) {
    if (!rooms.has(roomId)) rooms.set(roomId, new Map());
    return rooms.get(roomId);
  }

  function push(entry, payload) {
    try {
      entry.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
      /* stream already gone; cleanup happens on 'close' */
    }
  }

  function broadcast(peers, payload, exceptId) {
    for (const [id, entry] of peers) {
      if (id !== exceptId) push(entry, payload);
    }
  }

  function drop(roomId, peerId) {
    const peers = rooms.get(roomId);
    if (!peers) return;
    const entry = peers.get(peerId);
    if (!entry) return;
    clearInterval(entry.heartbeat);
    try { entry.res.end(); } catch { /* ignore */ }
    peers.delete(peerId);
    broadcast(peers, { type: 'peer-left', peer: peerId });
    if (peers.size === 0) rooms.delete(roomId);
  }

  return { rooms, room, push, broadcast, drop };
}

function createHandler(ctx) {
  const { reg, config } = ctx;

  return async function handler(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendJson(res, 400, { error: 'bad url' });
    }
    const p = url.pathname;

    // ---- config: which ICE servers the browser may use -------------------
    if (p === '/config' && req.method === 'GET') {
      // Use the host the browser actually loaded the page from, so a phone on
      // the LAN gets a STUN URL it can reach (not "localhost").
      const hostname = (req.headers.host || 'localhost').split(':')[0];
      const iceServers = config.stun
        ? [{ urls: `stun:${hostname}:${config.stunPort}` }]
        : [];
      return sendJson(res, 200, { iceServers, stun: config.stun, roomLimit: ROOM_LIMIT });
    }

    // ---- signalling stream ----------------------------------------------
    if (p === '/events' && req.method === 'GET') {
      const roomId = url.searchParams.get('room') || '';
      const peerId = url.searchParams.get('peer') || '';
      if (!ID_RE.test(roomId) || !ID_RE.test(peerId)) {
        return sendJson(res, 400, { error: 'invalid room or peer id' });
      }
      const peers = reg.room(roomId);
      if (peers.size >= ROOM_LIMIT && !peers.has(peerId)) {
        return sendJson(res, 409, { error: 'room is full' });
      }

      res.writeHead(200, {
        ...BASE_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');

      const others = [...peers.keys()];
      const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* ignore */ }
      }, 20000);
      if (heartbeat.unref) heartbeat.unref();

      peers.set(peerId, { res, heartbeat, joinedAt: Date.now() });
      reg.push(peers.get(peerId), { type: 'welcome', peer: peerId, peers: others });
      reg.broadcast(peers, { type: 'peer-joined', peer: peerId }, peerId);

      req.on('close', () => reg.drop(roomId, peerId));
      return;
    }

    // ---- signalling relay ------------------------------------------------
    if (p === '/signal' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
      const { room: roomId, from, to, payload } = body || {};
      if (!ID_RE.test(roomId || '') || !ID_RE.test(from || '')) {
        return sendJson(res, 400, { error: 'invalid room or sender' });
      }
      const peers = reg.rooms.get(roomId);
      if (!peers) return sendJson(res, 404, { error: 'no such room' });
      if (!peers.has(from)) return sendJson(res, 403, { error: 'not in room' });

      if (to) {
        const target = peers.get(to);
        if (!target) return sendJson(res, 404, { error: 'no such peer' });
        reg.push(target, { type: 'signal', from, data: payload });
      } else {
        reg.broadcast(peers, { type: 'signal', from, data: payload }, from);
      }
      return sendJson(res, 200, { ok: true });
    }

    // ---- explicit leave (the SSE close also triggers it) -----------------
    if (p === '/leave' && req.method === 'POST') {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
      if (body && body.room && body.peer) reg.drop(body.room, body.peer);
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/health') return sendJson(res, 200, { ok: true, rooms: reg.rooms.size });

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    return serveStatic(req, res, p);
  };
}

/**
 * Minimal STUN (RFC 5389) binding responder, so NAT traversal needs no
 * third-party server. Answers IPv4 binding requests with XOR-MAPPED-ADDRESS.
 * It is not a TURN relay: symmetric NAT still needs a relay, which is a
 * deliberate limitation (see README).
 */
function startStun(port) {
  const MAGIC = 0x2112a442;
  const sock = dgram.createSocket('udp4');

  sock.on('message', (msg, rinfo) => {
    if (msg.length < 20) return;
    const type = msg.readUInt16BE(0);
    const cookie = msg.readUInt32BE(4);
    if (type !== 0x0001 || cookie !== MAGIC) return; // binding request only
    if (rinfo.family !== 'IPv4') return;

    const txid = msg.subarray(8, 20);
    const addr = rinfo.address.split('.').map(Number);
    const addrBuf = Buffer.from(addr);
    const xorPort = rinfo.port ^ (MAGIC >>> 16);
    const xorAddr = Buffer.alloc(4);
    for (let i = 0; i < 4; i++) xorAddr[i] = addrBuf[i] ^ ((MAGIC >>> (24 - i * 8)) & 0xff);

    const attr = (attrType, value) => {
      const b = Buffer.alloc(4 + value.length);
      b.writeUInt16BE(attrType, 0);
      b.writeUInt16BE(value.length, 2);
      value.copy(b, 4);
      return b;
    };

    // XOR-MAPPED-ADDRESS value: 1 byte reserved, 1 byte family, 2 bytes port, 4 bytes address
    const xorMapped = Buffer.concat([Buffer.from([0, 0x01]), (() => {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(xorPort, 0);
      return b;
    })(), xorAddr]);
    const mapped = Buffer.concat([Buffer.from([0, 0x01]), (() => {
      const b = Buffer.alloc(2);
      b.writeUInt16BE(rinfo.port, 0);
      return b;
    })(), addrBuf]);

    const body = Buffer.concat([attr(0x0020, xorMapped), attr(0x0001, mapped)]);
    const head = Buffer.alloc(20);
    head.writeUInt16BE(0x0101, 0); // binding success response
    head.writeUInt16BE(body.length, 2);
    head.writeUInt32BE(MAGIC, 4);
    txid.copy(head, 8);

    sock.send(Buffer.concat([head, body]), rinfo.port, rinfo.address);
  });

  sock.on('error', (err) => {
    console.error(`[stun] ${err.message} — continuing without STUN`);
    try { sock.close(); } catch { /* ignore */ }
  });

  return new Promise((resolve) => {
    sock.bind(port, () => {
      console.log(`[stun] answering binding requests on udp/${port}`);
      resolve(sock);
    });
  });
}

/**
 * Start everything. Returns { close() } plus the URLs to open.
 */
async function start(opts = {}) {
  const port = opts.port ?? Number(process.env.PORT || 8080);
  const host = opts.host ?? '0.0.0.0';
  const stunEnabled = opts.stun ?? process.env.STUN === '1';
  const stunPort = opts.stunPort ?? Number(process.env.STUN_PORT || 3478);

  const reg = createRooms();
  const iceServers = [];
  if (stunEnabled) iceServers.push({ urls: `stun:${opts.publicHost || 'localhost'}:${stunPort}` });

  const handler = createHandler({ reg, config: { iceServers, stun: stunEnabled, stunPort } });

  // HTTPS if a local certificate is present (needed for camera access from a
  // phone over the LAN — browsers only allow getUserMedia on secure origins).
  const certPath = path.join(__dirname, 'certs', 'cert.pem');
  const keyPath = path.join(__dirname, 'certs', 'key.pem');
  const useTls = fs.existsSync(certPath) && fs.existsSync(keyPath);
  const server = useTls
    ? https.createServer({ cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) }, handler)
    : http.createServer(handler);

  let stunSock = null;
  if (stunEnabled) stunSock = await startStun(stunPort);

  await new Promise((resolve) => server.listen(port, host, resolve));
  const actual = server.address().port;
  const scheme = useTls ? 'https' : 'http';
  const urls = [`${scheme}://localhost:${actual}`, ...lanAddresses().map((ip) => `${scheme}://${ip}:${actual}`)];

  console.log('');
  console.log('  LocalCall is running');
  console.log(`  open:  ${urls.join('\n         ')}`);
  console.log(`  mode:  ${useTls ? 'HTTPS (self-signed)' : 'HTTP'} · STUN ${stunEnabled ? 'on' : 'off'} · zero dependencies`);
  console.log('');

  return {
    server,
    urls,
    port: actual,
    close: () => new Promise((resolve) => {
      for (const peers of reg.rooms.values()) {
        for (const entry of peers.values()) {
          clearInterval(entry.heartbeat);
          try { entry.res.end(); } catch { /* ignore */ }
        }
      }
      reg.rooms.clear();
      if (stunSock) { try { stunSock.close(); } catch { /* ignore */ } }
      server.close(() => resolve());
    }),
  };
}

if (require.main === module) {
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { start, startStun, createRooms };
