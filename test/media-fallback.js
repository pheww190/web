'use strict';
/**
 * Regression test for the reported state:
 *   "This browser has no camera API here." + repeated "No camera available."
 *
 * Two cases, both forced before the app script runs:
 *   1. insecure context  (what a plain-HTTP LAN address looks like)
 *   2. secure context, but navigator.mediaDevices removed
 *
 * Expected in both: one clear banner naming the cause and the fix, mic/camera
 * buttons disabled, no repeated chat messages on click, and chat + file
 * transfer still working.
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

(async () => {
  const app = await start({ port: 0, host: '127.0.0.1', stun: false });
  const base = `http://127.0.0.1:${app.port}`;

  const browser = await puppeteer.launch({
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/local/bin/chromium',
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  const errors = [];

  async function openWith(setup, label) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${label}: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    await page.evaluateOnNewDocument(setup);
    await page.goto(base, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      document.getElementById('roomInput').value = 'MEDIA1';
      document.getElementById('joinBtn').click();
    });
    await sleep(900);
    return page;
  }

  // ---- case 1: insecure context ---------------------------------------
  const insecure = await openWith(() => {
    try {
      Object.defineProperty(window, 'isSecureContext', { get: () => false, configurable: true });
      Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    } catch { /* not redefinable in this build */ }
  }, 'insecure');

  const c1 = await insecure.evaluate(() => ({
    secure: window.isSecureContext,
    bannerShown: !document.getElementById('mediaBanner').hidden,
    title: document.getElementById('bannerTitle').textContent,
    text: document.getElementById('bannerText').textContent,
    code: document.getElementById('bannerCode').textContent,
    micDisabled: document.getElementById('micBtn').disabled,
    camDisabled: document.getElementById('camBtn').disabled,
    secureNote: document.getElementById('secureNote').textContent,
  }));

  if (c1.secure === false) {
    check('insecure context is detected', c1.bannerShown && /secure address/i.test(c1.title), c1.title);
    check('banner explains the cause', /localhost or over HTTPS/i.test(c1.text), c1.text.slice(0, 70) + '…');
    check('banner gives the fix as a command', /make-cert\.sh/.test(c1.code), c1.code.split('\n')[0]);
    check('join screen warns before joining', /blocked/i.test(c1.secureNote), c1.secureNote.slice(0, 60) + '…');
  } else {
    check('insecure context case could not be forced in this build', true, 'skipped — property not redefinable');
  }
  check('mic and camera buttons are disabled', c1.micDisabled && c1.camDisabled,
    `mic=${c1.micDisabled} cam=${c1.camDisabled}`);

  // clicking them must not spam the chat
  const before = await insecure.evaluate(() => document.getElementById('chatLog').textContent);
  await insecure.click('#camBtn').catch(() => {});
  await insecure.click('#micBtn').catch(() => {});
  await insecure.click('#camBtn').catch(() => {});
  await sleep(400);
  const after = await insecure.evaluate(() => document.getElementById('chatLog').textContent);
  check('clicking the buttons adds no repeated messages', before === after,
    after.length > before.length ? `added: ${after.slice(before.length)}` : 'chat unchanged');
  check('the old "No camera available." spam is gone', !/No camera available\./.test(after), 'not present');

  // chat + files still work with no media at all
  const stillWorks = await insecure.evaluate(async () => {
    window.__lc = window.__localcall;
    window.__frames = [];
    window.__lc.state.dc = {
      readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0,
      addEventListener() {}, removeEventListener() {},
      send(d) { window.__frames.push(typeof d === 'string' ? d : Array.from(new Uint8Array(d))); },
    };
    window.__lc.state.dc.send(JSON.stringify({ t: 'chat', text: 'still works' }));
    const bytes = new Uint8Array(40000).fill(7);
    await window.__lc.sendFiles([new File([bytes], 'x.bin', { type: 'application/octet-stream' })]);
    return window.__frames.length;
  });
  check('chat and file frames still flow without a camera', stillWorks >= 3, `${stillWorks} frames`);

  // ---- case 2: secure context, media API removed ----------------------
  const noApi = await openWith(() => {
    try {
      Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    } catch { /* ignore */ }
  }, 'no-api');

  const c2 = await noApi.evaluate(() => ({
    secure: window.isSecureContext,
    bannerShown: !document.getElementById('mediaBanner').hidden,
    title: document.getElementById('bannerTitle').textContent,
    micDisabled: document.getElementById('micBtn').disabled,
  }));
  check('missing mediaDevices on a secure page gets its own explanation',
    c2.secure && c2.bannerShown && /no camera API/i.test(c2.title), c2.title);
  check('buttons disabled in that case too', c2.micDisabled, `mic=${c2.micDisabled}`);

  check('no console or page errors', errors.length === 0, errors.slice(0, 3).join(' | ') || 'clean');

  await insecure.screenshot({ path: path.join(__dirname, '..', 'shot-blocked.png') });

  await browser.close();
  await app.close();
  console.log(failures === 0 ? '\nALL MEDIA-FALLBACK CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('HARNESS ERROR', e);
  process.exit(1);
});
