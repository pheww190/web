'use strict';
/**
 * End-to-end check for LocalCall. Runs the real server, joins two peers over
 * SSE, relays a signalling message, checks the room cap, checks the leave
 * event, and exercises the built-in STUN responder with a real binding
 * request. Also asserts the client makes no third-party requests.
 */

const http = require('node:http');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { start } = require('../server.js');

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures++;
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ port, path: p, host: '127.0.0.1' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

function post(port, p, obj) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(obj));
    const req = http.request(
      { port, path: p, host: '127.0.0.1', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

/** Open an SSE stream and collect parsed events. */
function stream(port, room, peer) {
  const events = [];
  const waiters = [];
  const req = http.get({ port, path: `/events?room=${room}&peer=${peer}`, host: '127.0.0.1' }, (res) => {
    res.setEncoding('utf8');
    let buf = '';
    res.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of raw.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          try {
            events.push(JSON.parse(line.slice(6)));
          } catch { /* ignore */ }
        }
        for (const w of waiters.splice(0)) w();
      }
    });
    res.on('error', () => {});
  });
  req.on('error', () => {});

  return {
    events,
    status: () => events,
    waitFor(predicate, timeout = 3000) {
      return new Promise((resolve) => {
        const started = Date.now();
        const tick = () => {
          const hit = events.find(predicate);
          if (hit) return resolve(hit);
          if (Date.now() - started > timeout) return resolve(null);
          waiters.push(() => setTimeout(tick, 5));
          setTimeout(tick, 50);
        };
        tick();
      });
    },
    close: () => req.destroy(),
  };
}

function stunQuery(port) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const MAGIC = 0x2112a442;
    const txid = crypto.randomBytes(12);
    const req = Buffer.alloc(20);
    req.writeUInt16BE(0x0001, 0);
    req.writeUInt16BE(0, 2);
    req.writeUInt32BE(MAGIC, 4);
    txid.copy(req, 8);

    const timer = setTimeout(() => {
      sock.close();
      reject(new Error('stun timeout'));
    }, 2000);

    sock.on('message', (msg) => {
      clearTimeout(timer);
      sock.close();
      const type = msg.readUInt16BE(0);
      const len = msg.readUInt16BE(2);
      const okTxid = msg.subarray(8, 20).equals(txid);
      // walk attributes for XOR-MAPPED-ADDRESS (0x0020)
      let offset = 20;
      let mapped = null;
      while (offset + 4 <= 20 + len) {
        const atype = msg.readUInt16BE(offset);
        const alen = msg.readUInt16BE(offset + 2);
        const value = msg.subarray(offset + 4, offset + 4 + alen);
        if (atype === 0x0020 && value.length === 8) {
          const family = value[1];
          const port = value.readUInt16BE(2) ^ (MAGIC >>> 16);
          const addr = Buffer.from(value.subarray(4, 8));
          for (let i = 0; i < 4; i++) addr[i] ^= (MAGIC >>> (24 - i * 8)) & 0xff;
          mapped = { family, port, address: [...addr].join('.') };
        }
        offset += 4 + alen + ((4 - (alen % 4)) % 4);
      }
      resolve({ type, okTxid, mapped });
    });

    sock.bind(0, '127.0.0.1', () => {
      sock.send(req, port, '127.0.0.1');
    });
    sock.on('error', reject);
  });
}

(async () => {
  // ---- 0. no third-party references in the client ----------------------
  const pub = path.join(__dirname, '..', 'public');
  const clientFiles = ['index.html', 'app.js', 'style.css'];
  const offenders = [];
  for (const f of clientFiles) {
    const text = fs.readFileSync(path.join(pub, f), 'utf8');
    // A real external reference has a hostname after the scheme. Prose like
    // "over HTTPS" or a placeholder like https://<your-lan-ip> is not one.
    const urls = text.match(/https?:\/\/[a-z0-9]/gi) || [];
    for (const u of urls) offenders.push(`${f}: ${u}`);
    const ext = text.match(/(src|href)\s*=\s*["']\/\//g) || [];
    for (const e of ext) offenders.push(`${f}: protocol-relative asset`);
  }
  check('client references no external URL', offenders.length === 0, offenders.join(', ') || 'none found');

  const deps = Object.keys(require('../package.json').dependencies || {});
  check('package.json has no dependencies', deps.length === 0, deps.join(', ') || 'zero');

  // ---- 1. start the real server ---------------------------------------
  const app = await start({ port: 0, host: '127.0.0.1', stun: true, stunPort: 0 + 34780 });
  const port = app.port;
  check('server starts', !!port, `listening on ${port}`);

  const index = await get(port, '/');
  const html = index.body.toString();
  check('GET / serves the app', index.status === 200 && html.includes('LocalCall'), `status ${index.status}`);
  check('CSP is same-origin only', /connect-src 'self'/.test(index.headers['content-security-policy'] || ''), 'connect-src self');

  const css = await get(port, '/style.css');
  check('GET /style.css', css.status === 200 && /text\/css/.test(css.headers['content-type']), css.headers['content-type']);
  const js = await get(port, '/app.js');
  check('GET /app.js', js.status === 200 && /javascript/.test(js.headers['content-type']), js.headers['content-type']);

  const cfg = await get(port, '/config');
  const cfgJson = JSON.parse(cfg.body.toString());
  check('GET /config returns ICE config', cfg.status === 200 && Array.isArray(cfgJson.iceServers), JSON.stringify(cfgJson.iceServers));

  const trav = await get(port, '/../server.js');
  check('path traversal refused', trav.status === 404 || trav.status === 403, `status ${trav.status}`);

  // ---- 2. two peers join the same room --------------------------------
  const a = stream(port, 'TESTRM', 'peeraaa');
  const wa = await a.waitFor((e) => e.type === 'welcome');
  check('peer A gets welcome', !!wa && wa.peers.length === 0, JSON.stringify(wa && wa.peers));

  const b = stream(port, 'TESTRM', 'peerbbb');
  const wb = await b.waitFor((e) => e.type === 'welcome');
  check('peer B sees peer A in welcome', !!wb && wb.peers[0] === 'peeraaa', JSON.stringify(wb && wb.peers));

  const joined = await a.waitFor((e) => e.type === 'peer-joined');
  check('peer A is told that B joined', !!joined && joined.peer === 'peerbbb', JSON.stringify(joined));

  // ---- 3. signalling relay --------------------------------------------
  const offer = { description: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' } };
  const sent = await post(port, '/signal', { room: 'TESTRM', from: 'peerbbb', to: 'peeraaa', payload: offer });
  check('signal accepted', sent.status === 200, `status ${sent.status}`);
  const relayed = await a.waitFor((e) => e.type === 'signal');
  check('signal relayed to the right peer', !!relayed && relayed.from === 'peerbbb' && relayed.data.description.type === 'offer',
    relayed ? `from ${relayed.from}` : 'nothing received');

  const badRoom = await post(port, '/signal', { room: 'NOPE01', from: 'peeraaa', to: 'peerbbb', payload: offer });
  check('signal to unknown room rejected', badRoom.status === 404, `status ${badRoom.status}`);

  const intruder = await post(port, '/signal', { room: 'TESTRM', from: 'stranger', to: 'peeraaa', payload: offer });
  check('signal from non-member rejected', intruder.status === 403, `status ${intruder.status}`);

  // ---- 4. room cap -----------------------------------------------------
  const c = stream(port, 'TESTRM', 'peerccc');
  const wc = await c.waitFor((e) => e.type === 'welcome', 800);
  check('third peer is refused', !wc, wc ? 'unexpectedly admitted' : 'no welcome, room full');
  c.close();

  // ---- 5. leave --------------------------------------------------------
  b.close();
  const left = await a.waitFor((e) => e.type === 'peer-left');
  check('peer A is told that B left', !!left && left.peer === 'peerbbb', JSON.stringify(left));
  a.close();

  // ---- 6. STUN responder ----------------------------------------------
  const stun = await stunQuery(34780);
  check('STUN answers a binding request', stun.type === 0x0101 && stun.okTxid, `type 0x${stun.type.toString(16)}`);
  check('STUN returns a usable IPv4 mapping', !!stun.mapped && stun.mapped.family === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(stun.mapped.address),
    stun.mapped ? `${stun.mapped.address}:${stun.mapped.port}` : 'no mapping');

  await app.close();
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('TEST HARNESS ERROR', err);
  process.exit(1);
});
