'use strict';
/**
 * Protocol test for the data layer (chat + file drop).
 *
 * IMPORTANT: this is a stand-in transport. The sandbox's Chromium gathers zero
 * ICE candidates, so a real RTCPeerConnection cannot connect here. These tests
 * replace the DataChannel with an in-memory pipe so the *protocol* code —
 * chunking, backpressure guards, control messages, reassembly, SHA-256 check —
 * runs exactly as it does over the real channel. The media path and the real
 * channel are NOT covered by this file.
 */

const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { start } = require('../server.js');

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 20000, step = 100) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) return null;
    await sleep(step);
  }
}

(async () => {
  const app = await start({ port: 0, host: '127.0.0.1', stun: false });
  const base = `http://127.0.0.1:${app.port}`;

  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/local/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
  });

  const errors = [];
  async function openPage(label) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${label}: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    // Replace the transport with an in-memory pipe: frames are collected, then
    // replayed into the receiving page's handlers.
    await page.evaluate(() => {
      window.__frames = [];
      window.__lc = window.__localcall;
      window.__lc.state.dc = {
        readyState: 'open',
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        addEventListener() {},
        removeEventListener() {},
        send(data) {
          if (typeof data === 'string') {
            window.__frames.push({ kind: 'str', data });
          } else {
            window.__frames.push({ kind: 'bin', data: Array.from(new Uint8Array(data)) });
          }
        },
      };
    });
    return page;
  }

  const A = await openPage('A');
  const B = await openPage('B');

  // join both so the UI is in its live state
  for (const p of [A, B]) {
    await p.evaluate(() => {
      document.getElementById('roomInput').value = 'PROTO1';
      document.getElementById('joinBtn').click();
    });
    await sleep(350);
  }
  // re-stub after join (join() may have replaced the channel)
  for (const p of [A, B]) {
    await p.evaluate(() => {
      window.__frames = window.__frames || [];
      window.__lc = window.__localcall;
      window.__lc.state.dc = {
        readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0,
        addEventListener() {}, removeEventListener() {},
        send(data) {
          if (typeof data === 'string') window.__frames.push({ kind: 'str', data });
          else window.__frames.push({ kind: 'bin', data: Array.from(new Uint8Array(data)) });
        },
      };
    });
  }

  // ---- 1. chat over the protocol --------------------------------------
  await A.evaluate(() => window.__lc.state.dc.send(JSON.stringify({ t: 'chat', text: 'hello over the wire' })));
  const framesA = await A.evaluate(() => window.__frames.splice(0));
  const replayedChat = await B.evaluate((frames) => {
    for (const f of frames) {
      if (f.kind === 'str') window.__lc.handleControl(JSON.parse(f.data));
    }
    const nodes = [...document.querySelectorAll('#chatLog .msg.them')];
    return nodes.length ? nodes[nodes.length - 1].textContent : null;
  }, framesA);
  check('chat frame arrives and renders', !!replayedChat && replayedChat.includes('hello over the wire'), replayedChat || 'nothing');

  // ---- 2. file transfer -----------------------------------------------
  const SIZE = 180 * 1024 + 7; // deliberately not a chunk multiple
  await A.evaluate((size) => {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 11) & 0xff;
    const file = new File([bytes], 'payload.bin', { type: 'application/octet-stream' });
    window.__lc.sendFiles([file]);
  }, SIZE);

  // wait until the sender has emitted file-end (transfer finished)
  const frames = await waitFor(async () => {
    const f = await A.evaluate(() => window.__frames.slice());
    const done = f.some((x) => x.kind === 'str' && x.data.includes('"file-end"'));
    return done ? f : null;
  }, 30000);

  check('sender produced control + chunk frames', !!frames, frames ? `${frames.length} frames` : 'no frames');
  if (frames) {
    const control = frames.filter((f) => f.kind === 'str').map((f) => JSON.parse(f.data));
    const first = control.find((c) => c.t === 'file-start');
    const last = control.find((c) => c.t === 'file-end');
    check('first frame is file-start with name and size', first.t === 'file-start' && first.name === 'payload.bin' && first.size === SIZE,
      `${first.t} ${first.name} ${first.size}`);
    check('last frame is file-end carrying a SHA-256', last.t === 'file-end' && /^[0-9a-f]{64}$/.test(last.hash || ''), last.hash || 'no hash');

    const chunkCount = frames.filter((f) => f.kind === 'bin').length;
    check('payload split into 16 KiB chunks', chunkCount === Math.ceil(SIZE / (16 * 1024)),
      `${chunkCount} chunks for ${SIZE} bytes`);

    const bytes = frames.filter((f) => f.kind === 'bin').reduce((n, f) => n + f.data.length, 0);
    check('every byte accounted for', bytes === SIZE, `${bytes} of ${SIZE}`);

    // replay into the receiver, exactly as dc.onmessage would
    const received = await B.evaluate(async (frames) => {
      for (const f of frames) {
        if (f.kind === 'str') window.__lc.handleControl(JSON.parse(f.data));
        else window.__lc.handleChunk(new Uint8Array(f.data).buffer);
      }
      // finishReceive is async (blob + SHA-256), so poll for the Save link
      const deadline = Date.now() + 12000;
      let li = null;
      while (Date.now() < deadline) {
        li = document.querySelector('#transfers .transfer');
        if (li && li.querySelector('.t-save')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!li) return null;
      return {
        pct: li.querySelector('.t-pct').textContent,
        sub: li.querySelector('.t-sub').textContent,
        hasSave: !!li.querySelector('.t-save'),
        href: li.querySelector('.t-save') && li.querySelector('.t-save').getAttribute('href'),
      };
    }, frames);

    check('receiver shows 100% and a Save link', !!received && received.pct === '100%' && received.hasSave,
      received ? `${received.pct} save=${received.hasSave}` : 'no row');
    check('receiver verified the SHA-256', !!received && /SHA-256 matches/.test(received.sub), received ? received.sub : 'no verdict');
    check('receiver holds a real blob URL', !!received && /^blob:/.test(received.href || ''), received ? received.href.slice(0, 28) : 'none');
  }

  // ---- 3. UI state -----------------------------------------------------
  const ui = await A.evaluate(() => ({
    joinHidden: document.getElementById('joinScreen').hidden,
    roomChipShown: !document.getElementById('roomChip').hidden,
    roomCode: document.getElementById('roomCode').textContent,
    localVideo: !!document.getElementById('localVideo').srcObject,
    localDims: (() => { const v = document.getElementById('localVideo'); return v.videoWidth ? `${v.videoWidth}x${v.videoHeight}` : null; })(),
  }));
  check('join screen dismissed and room chip shown', ui.joinHidden && ui.roomChipShown, `code ${ui.roomCode}`);
  check('local camera preview is live', ui.localVideo && !!ui.localDims, ui.localDims || 'no frames');

  const external = await A.evaluate(() =>
    performance.getEntriesByType('resource').map((r) => r.name).filter((u) => !u.startsWith(location.origin)));
  check('no external resources loaded', external.length === 0, external.join(', ') || 'same-origin only');
  check('no console or page errors', errors.length === 0, errors.slice(0, 3).join(' | ') || 'clean');

  // ---- 4. screenshots for the visual check -----------------------------
  await A.screenshot({ path: path.join(__dirname, '..', 'shot-desktop.png') });
  await B.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await sleep(700);
  await B.screenshot({ path: path.join(__dirname, '..', 'shot-phone.png') });

  await browser.close();
  await app.close();
  console.log(failures === 0 ? '\nALL PROTOCOL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(1);
});
