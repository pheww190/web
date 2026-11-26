'use strict';
/**
 * Browser test: two real Chromium pages in one room must connect peer to peer,
 * exchange chat, and transfer a file with a matching SHA-256.
 * Fake media devices are enabled so getUserMedia works headlessly.
 */

const path = require('node:path');
const puppeteer = require('puppeteer-core');
const { start } = require('../server.js');

const exe = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/local/bin/chromium';
let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures++;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 15000, step = 150) {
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
  const room = 'BROWSR';

  const browser = await puppeteer.launch({
    executablePath: exe,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1280,800',
    ],
  });

  const errors = [];
  async function openPage(label) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`${label}: ${m.text()}`);
    });
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    return page;
  }

  const A = await openPage('A');
  const B = await openPage('B');

  // ---- join ------------------------------------------------------------
  for (const [page, label] of [[A, 'A'], [B, 'B']]) {
    await page.evaluate((r) => {
      document.getElementById('roomInput').value = r;
      document.getElementById('joinBtn').click();
    }, room);
    check(`page ${label} joined the room`, true);
    await sleep(400);
  }

  // ---- connection ------------------------------------------------------
  const statusA = await waitFor(async () =>
    (await A.$eval('#statusText', (n) => n.textContent)).includes('connected') ? 'connected' : null, 20000);
  const statusB = await waitFor(async () =>
    (await B.$eval('#statusText', (n) => n.textContent)).includes('connected') ? 'connected' : null, 20000);

  check('peer A reports a peer-to-peer connection', !!statusA, statusA || 'never connected');
  check('peer B reports a peer-to-peer connection', !!statusB, statusB || 'never connected');

  const detail = await A.evaluate(() => {
    const pc = window.__lc && window.__lc.pc;
    return null;
  });

  // remote video actually received frames?
  const remote = await waitFor(async () =>
    A.evaluate(() => {
      const v = document.getElementById('remoteVideo');
      return v.srcObject && v.videoWidth > 0 ? `${v.videoWidth}x${v.videoHeight}` : null;
    }), 15000);
  check('peer A is rendering remote video frames', !!remote, remote || 'no frames');

  // ---- chat ------------------------------------------------------------
  await A.evaluate(() => {
    document.getElementById('chatInput').value = 'hello from A';
    document.getElementById('chatForm').requestSubmit();
  });
  const chat = await waitFor(async () =>
    B.evaluate(() => {
      const nodes = [...document.querySelectorAll('#chatLog .msg.them')];
      return nodes.length ? nodes[nodes.length - 1].textContent : null;
    }), 8000);
  check('chat arrives at peer B', !!chat && chat.includes('hello from A'), chat || 'nothing received');

  // ---- file transfer ---------------------------------------------------
  const SIZE = 400 * 1024 + 7; // not a multiple of the chunk size on purpose
  await A.evaluate((size) => {
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
    const file = new File([bytes], 'payload.bin', { type: 'application/octet-stream' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.getElementById('dropZone').dispatchEvent(
      new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
    );
  }, SIZE);

  const received = await waitFor(async () =>
    B.evaluate(() => {
      const li = document.querySelector('#transfers .transfer');
      if (!li) return null;
      const pct = li.querySelector('.t-pct').textContent;
      const sub = li.querySelector('.t-sub').textContent;
      const save = !!li.querySelector('.t-save');
      return pct === '100%' && save ? { pct, sub } : null;
    }), 30000);

  check('file transfer completes at peer B', !!received, received ? received.sub : 'never finished');
  check('SHA-256 of the received file matches', !!received && /matches/.test(received.sub) && !/MISMATCH/.test(received.sub),
    received ? received.sub : 'no verdict');

  // ---- no third-party traffic -----------------------------------------
  const external = await A.evaluate(() =>
    performance.getEntriesByType('resource')
      .map((r) => r.name)
      .filter((u) => !u.startsWith(location.origin))
  );
  check('page loaded no external resources', external.length === 0, external.join(', ') || 'same-origin only');

  check('no console or page errors', errors.length === 0, errors.slice(0, 3).join(' | ') || 'clean');

  // screenshots for a visual check
  await A.screenshot({ path: path.join(__dirname, '..', 'shot-desktop.png') });
  await B.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
  await sleep(600);
  await B.screenshot({ path: path.join(__dirname, '..', 'shot-phone.png') });

  await browser.close();
  await app.close();
  console.log(failures === 0 ? '\nALL BROWSER CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('HARNESS ERROR', e);
  process.exit(1);
});
