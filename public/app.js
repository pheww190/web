'use strict';
/**
 * LocalCall client.
 *
 * - media: getUserMedia -> RTCPeerConnection, perfect-negotiation pattern
 * - data:  one negotiated DataChannel (id 0) carrying chat + file chunks
 * - files: 16 KiB chunks with backpressure, SHA-256 check at the end
 *
 * No third-party code: no libraries, no CDN, no external STUN/TURN. The only
 * network peers are this server (for signalling) and the other browser.
 */

const $ = (id) => document.getElementById(id);

// Add ?debug=1 to the URL to trace signalling in the browser console.
const DEBUG = new URLSearchParams(location.search).has('debug');
const dbg = (...args) => { if (DEBUG) console.log('[localcall]', ...args); };

const el = {
  roomChip: $('roomChip'), roomCode: $('roomCode'), copyRoom: $('copyRoom'),
  status: $('status'), statusDot: $('statusDot'), statusText: $('statusText'),
  stage: $('stage'), remoteVideo: $('remoteVideo'), localVideo: $('localVideo'),
  stageEmpty: $('stageEmpty'),
  micBtn: $('micBtn'), camBtn: $('camBtn'), leaveBtn: $('leaveBtn'),
  dropZone: $('dropZone'), fileInput: $('fileInput'), transfers: $('transfers'),
  chatLog: $('chatLog'), chatForm: $('chatForm'), chatInput: $('chatInput'),
  joinScreen: $('joinScreen'), joinBtn: $('joinBtn'), newRoom: $('newRoom'),
  roomInput: $('roomInput'), joinNote: $('joinNote'), secureNote: $('secureNote'),
  banner: $('mediaBanner'), bannerTitle: $('bannerTitle'), bannerText: $('bannerText'),
  bannerCode: $('bannerCode'), bannerReload: $('bannerReload'),
};

// Why the camera is missing, and what to do about it. Every branch below has a
// real cause, so the user gets a fix instead of a repeated "no camera".
const MEDIA_HELP = {
  insecure: {
    title: 'Camera blocked: this page is not on a secure address',
    text: 'Browsers only expose the camera and microphone on localhost or over HTTPS. This page is on plain HTTP, so the browser hides the media API completely. Chat and file transfer still work.',
    code: 'sh scripts/make-cert.sh <your-lan-ip>\nthen open https://<your-lan-ip>:8080',
  },
  'no-api': {
    title: 'This browser exposes no camera API',
    text: 'navigator.mediaDevices is missing. That happens on insecure origins, inside some in-app browsers, and in older browsers. Chat and file transfer still work.',
    code: '',
  },
  denied: {
    title: 'Camera and microphone permission was refused',
    text: 'Allow them from the camera icon in the address bar, then reload. If the page is in a private window or an embedded frame, open it in a normal tab.',
    code: '',
  },
  'no-device': {
    title: 'No camera or microphone found',
    text: 'The browser sees no capture device. Plug one in (or pick another device in the OS settings), then reload.',
    code: '',
  },
  busy: {
    title: 'The camera is already in use',
    text: 'Another app or tab holds it. Close that app, then reload this page.',
    code: '',
  },
  failed: {
    title: 'The camera could not start',
    text: 'The browser reported an unexpected error while opening the device. Reloading usually clears it; if not, try another browser.',
    code: '',
  },
};

const CHUNK = 16 * 1024;            // safe for every browser's SCTP limit
const HIGH_WATER = 4 * 1024 * 1024; // pause sending above this
const LOW_WATER = 1 * 1024 * 1024;
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const state = {
  room: null,
  me: null,
  peer: null,
  pc: null,
  dc: null,
  stream: null,
  es: null,
  iceServers: [],
  polite: true,
  initiator: false,
  pendingCandidates: [],
  makingOffer: false,
  ignoreOffer: false,
  joined: false,
  sending: false,
  incoming: null,
  micOn: true,
  camOn: true,
  mediaBlocked: null,
};

/* ------------------------------------------------------------------ utils */

function randomId(len = 10) {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('');
}

function normalizeRoom(v) {
  return (v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
}

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(ms) {
  if (!isFinite(ms) || ms <= 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function setStatus(kind, text) {
  el.statusText.textContent = text;
  el.statusDot.className = `dot ${kind}`;
  el.status.title = text;
}

function systemMessage(text) {
  const p = document.createElement('div');
  p.className = 'msg sys';
  p.textContent = text;
  el.chatLog.appendChild(p);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}

function note(text) {
  el.joinNote.textContent = text;
  if (state.joined) systemMessage(text);
}

/* ------------------------------------------------------------------- join */

async function join() {
  if (state.joined) return;
  const code = normalizeRoom(el.roomInput.value) || randomId(6);
  state.room = code;
  state.me = randomId(10);
  state.joined = true;

  el.roomCode.textContent = code;
  el.roomChip.hidden = false;
  el.joinScreen.hidden = true;
  el.joinNote.textContent = '';
  setStatus('waiting', 'waiting for the other person');
  systemMessage(`You joined room ${code}. Share the code with the other person.`);

  try {
    const cfg = await fetch('/config', { cache: 'no-store' }).then((r) => r.json());
    state.iceServers = cfg.iceServers || [];
  } catch {
    state.iceServers = [];
  }

  await startLocalMedia();
  openSignalling();
}

function showMediaBanner(kind) {
  const help = MEDIA_HELP[kind] || MEDIA_HELP.failed;
  el.bannerTitle.textContent = help.title;
  el.bannerText.textContent = help.text;
  if (help.code) {
    el.bannerCode.textContent = help.code;
    el.bannerCode.hidden = false;
  } else {
    el.bannerCode.hidden = true;
  }
  el.banner.hidden = false;
}

function blockMedia(kind, detail) {
  state.mediaBlocked = kind;
  el.localVideo.hidden = true;
  showMediaBanner(kind);
  el.micBtn.disabled = true;
  el.camBtn.disabled = true;
  el.micBtn.title = 'Microphone unavailable — see the notice';
  el.camBtn.title = 'Camera unavailable — see the notice';
  systemMessage(`${MEDIA_HELP[kind].title}${detail ? ` (${detail})` : ''}`);
}

function mediaErrorKind(name) {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'denied';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'no-device';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'busy';
    default:
      return 'failed';
  }
}

async function startLocalMedia() {
  // 1. the page itself is not allowed to touch capture devices
  if (!window.isSecureContext) return blockMedia('insecure');
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return blockMedia('no-api');
  }

  // 2. ask for both, then fall back in a way that keeps the reason honest
  try {
    state.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (err) {
    dbg('getUserMedia failed', err.name, err.message);

    if (err.name === 'OverconstrainedError') {
      try {
        state.stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      } catch (err2) {
        return blockMedia(mediaErrorKind(err2.name), err2.name);
      }
    } else if (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError') {
      // no camera, but maybe a microphone: join with audio only
      try {
        state.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        systemMessage('No camera on this device — joined with audio only.');
      } catch (err2) {
        return blockMedia('no-device', err2.name);
      }
    } else {
      return blockMedia(mediaErrorKind(err.name), err.name);
    }
  }

  if (state.stream) {
    el.localVideo.srcObject = state.stream;
    syncMediaButtons();
  }
}

function openSignalling() {
  const url = `/events?room=${encodeURIComponent(state.room)}&peer=${encodeURIComponent(state.me)}`;
  const es = new EventSource(url);
  state.es = es;

  es.onopen = () => {
    if (!state.peer) setStatus('waiting', 'waiting for the other person');
  };

  es.onerror = async () => {
    if (!state.joined) return;
    // 409 comes back as a plain error with no data; check the room size once.
    try {
      const r = await fetch(`/config`, { cache: 'no-store' });
      if (r.ok) setStatus('error', 'signalling interrupted — retrying');
    } catch {
      setStatus('error', 'signalling lost');
    }
  };

  es.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleServerEvent(msg);
  };
}

function handleServerEvent(msg) {
  if (msg.type === 'welcome') {
    if (msg.peers && msg.peers.length) {
      state.peer = msg.peers[0];
      systemMessage('The other person is here. Connecting…');
      createPeer();
    }
    return;
  }
  if (msg.type === 'peer-joined') {
    if (msg.peer === state.me) return;
    state.peer = msg.peer;
    systemMessage('The other person joined. Connecting…');
    createPeer();
    return;
  }
  if (msg.type === 'peer-left') {
    if (msg.peer !== state.peer) return;
    systemMessage('The other person left.');
    teardownPeer();
    setStatus('waiting', 'waiting for the other person');
    return;
  }
  if (msg.type === 'signal') {
    handleSignal(msg.from, msg.data);
  }
}

async function signal(payload) {
  if (!state.room || !state.me) return;
  dbg('send', payload.description ? payload.description.type : 'candidate');
  try {
    await fetch('/signal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: state.room, from: state.me, to: state.peer, payload }),
    });
  } catch (e) {
    console.warn('signal failed', e);
  }
}

/* --------------------------------------------------- peer + negotiation */

function createPeer() {
  closePeer();
  const pc = new RTCPeerConnection({ iceServers: state.iceServers, iceCandidatePoolSize: 2 });
  state.pc = pc;
  state.polite = state.me > state.peer; // deterministic tie-break
  // Exactly one side creates offers. Both peers compute the same answer from
  // their two ids, so they always agree who that is — no glare, no livelock.
  state.initiator = state.me < state.peer;
  state.pendingCandidates = [];

  if (state.stream) {
    for (const track of state.stream.getTracks()) pc.addTrack(track, state.stream);
  }

  const dc = pc.createDataChannel('data', { negotiated: true, id: 0, ordered: true });
  dc.binaryType = 'arraybuffer';
  dc.bufferedAmountLowThreshold = LOW_WATER;
  state.dc = dc;
  wireDataChannel(dc);

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) signal({ candidate: candidate.toJSON() });
  };

  pc.ontrack = ({ streams }) => {
    if (streams && streams[0]) {
      el.remoteVideo.srcObject = streams[0];
      el.stageEmpty.hidden = true;
    }
  };

  pc.onnegotiationneeded = async () => {
    if (!state.initiator || pc.signalingState !== 'stable') return;
    try {
      dbg('negotiationneeded → offer');
      state.makingOffer = true;
      await pc.setLocalDescription();
      signal({ description: pc.localDescription });
    } catch (err) {
      console.error('negotiation failed', err);
    } finally {
      state.makingOffer = false;
    }
  };

  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'connected') {
      setStatus('live', 'connected · peer to peer');
      el.stageEmpty.hidden = !!el.remoteVideo.srcObject;
    } else if (s === 'connecting') {
      setStatus('connecting', 'connecting…');
    } else if (s === 'disconnected') {
      setStatus('error', 'connection unstable');
    } else if (s === 'failed') {
      setStatus('error', 'connection failed — try again');
    }
  };
}

async function handleSignal(from, data) {
  if (!state.pc || from !== state.peer || !data) {
    dbg('drop signal', { hasPc: !!state.pc, from, peer: state.peer });
    return;
  }
  const pc = state.pc;
  dbg('recv', data.description ? data.description.type : 'candidate', 'state', pc.signalingState);
  try {
    if (data.description) {
      const desc = data.description;

      if (desc.type === 'offer') {
        const collision = state.makingOffer || pc.signalingState !== 'stable';
        // Only the non-initiator should ever be answering, but keep the
        // perfect-negotiation guard for the rare simultaneous-renegotiation case.
        state.ignoreOffer = !state.polite && collision;
        dbg('offer received', { collision, polite: state.polite, ignore: state.ignoreOffer });
        if (state.ignoreOffer) return;

        if (collision) await pc.setLocalDescription({ type: 'rollback' });
        await pc.setRemoteDescription(desc);
        await flushCandidates();
        await pc.setLocalDescription(); // implicit answer
        signal({ description: pc.localDescription });
      } else if (desc.type === 'answer') {
        if (pc.signalingState !== 'have-local-offer') {
          dbg('ignoring stale answer in', pc.signalingState);
          return;
        }
        await pc.setRemoteDescription(desc);
        await flushCandidates();
      }
    } else if (data.candidate) {
      if (!pc.remoteDescription) {
        state.pendingCandidates.push(data.candidate);
        return;
      }
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (err) {
        if (!state.ignoreOffer) console.warn('candidate rejected', err.message);
      }
    }
  } catch (err) {
    console.error('signal handling failed', err);
  }
}

async function flushCandidates() {
  const queued = state.pendingCandidates;
  state.pendingCandidates = [];
  for (const c of queued) {
    try {
      await state.pc.addIceCandidate(c);
    } catch (err) {
      console.warn('queued candidate rejected', err.message);
    }
  }
}

function closePeer() {
  if (state.dc) {
    try { state.dc.close(); } catch { /* ignore */ }
    state.dc = null;
  }
  if (state.pc) {
    try { state.pc.close(); } catch { /* ignore */ }
    state.pc = null;
  }
}

function teardownPeer() {
  closePeer();
  state.peer = null;
  state.incoming = null;
  state.sending = false;
  el.remoteVideo.srcObject = null;
  el.stageEmpty.hidden = false;
}

/* ------------------------------------------------------- data channel */

function isLinkOpen() {
  return !!state.dc && state.dc.readyState === 'open';
}

function wireDataChannel(dc) {
  dc.onopen = () => {
    systemMessage('Direct channel open — chat and file drop are ready.');
    setStatus('live', 'connected · peer to peer');
  };
  dc.onclose = () => {
    systemMessage('Direct channel closed.');
  };
  dc.onerror = (e) => console.warn('data channel error', e);

  dc.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      handleControl(msg);
    } else {
      handleChunk(ev.data);
    }
  };
}

function handleControl(msg) {
  switch (msg.t) {
    case 'chat':
      addChat('them', String(msg.text || '').slice(0, 2000));
      break;
    case 'file-start':
      beginReceive(msg);
      break;
    case 'file-end':
      finishReceive(msg);
      break;
    case 'file-cancel':
      cancelReceive();
      break;
    default:
      break;
  }
}

/* ------------------------------------------------------------------ chat */

function addChat(who, text) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${who}`;
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = who === 'me' ? 'you' : 'them';
  const body = document.createElement('span');
  body.textContent = text;
  wrap.append(meta, body);
  el.chatLog.appendChild(wrap);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}

el.chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.chatInput.value.trim();
  if (!text) return;
  if (!isLinkOpen()) {
    systemMessage('Not connected yet — chat needs the direct channel.');
    return;
  }
  state.dc.send(JSON.stringify({ t: 'chat', text }));
  addChat('me', text);
  el.chatInput.value = '';
});

/* ----------------------------------------------------------- file sending */

function transferRow(name, size, verb) {
  const li = document.createElement('li');
  li.className = 'transfer';

  const top = document.createElement('div');
  top.className = 't-top';
  const title = document.createElement('span');
  title.className = 't-name';
  title.textContent = name;
  const pct = document.createElement('span');
  pct.className = 't-pct';
  pct.textContent = '0%';
  top.append(title, pct);

  const bar = document.createElement('div');
  bar.className = 't-bar';
  const fill = document.createElement('i');
  bar.appendChild(fill);

  const sub = document.createElement('div');
  sub.className = 't-sub';
  sub.textContent = `${verb} · ${fmtBytes(size)}`;

  li.append(top, bar, sub);
  el.transfers.prepend(li);

  return {
    li,
    progress(done, total, startedAt) {
      const ratio = total ? Math.min(1, done / total) : 0;
      fill.style.width = `${(ratio * 100).toFixed(1)}%`;
      pct.textContent = `${Math.round(ratio * 100)}%`;
      const elapsed = Math.max(1, performance.now() - startedAt);
      const rate = done / (elapsed / 1000);
      const eta = rate > 0 ? ((total - done) / rate) * 1000 : Infinity;
      sub.textContent = `${verb} · ${fmtBytes(done)} of ${fmtBytes(total)} · ${fmtBytes(rate)}/s · ${fmtTime(eta)} left`;
    },
    done(text) {
      fill.style.width = '100%';
      pct.textContent = '100%';
      li.classList.add('ok');
      sub.textContent = text;
    },
    fail(text) {
      li.classList.add('bad');
      sub.textContent = text;
    },
    finish(url, downloadName, verified) {
      li.classList.add('ok');
      const a = document.createElement('a');
      a.href = url;
      a.download = downloadName;
      a.className = 't-save';
      a.textContent = 'Save';
      top.appendChild(a);
      sub.textContent = verified === null
        ? 'received · hash not checked'
        : verified ? 'received · SHA-256 matches' : 'received · SHA-256 MISMATCH';
      if (verified === false) li.classList.add('bad');
    },
  };
}

function drain() {
  const dc = state.dc;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      dc.removeEventListener('bufferedamountlow', finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 10000);
    dc.addEventListener('bufferedamountlow', finish);
  });
}

async function sha256Hex(file) {
  if (!crypto.subtle) return null;
  try {
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

async function sendFiles(fileList) {
  const files = [...fileList].filter((f) => f && f.size >= 0);
  if (!files.length) return;
  if (!isLinkOpen()) {
    systemMessage('Connect to the other person before sending files.');
    return;
  }
  if (state.sending) {
    systemMessage('A transfer is already running — one at a time.');
    return;
  }
  state.sending = true;
  try {
    for (const file of files) await sendOne(file);
  } catch (err) {
    console.error('send failed', err);
    systemMessage(`Transfer stopped: ${err.message}`);
  } finally {
    state.sending = false;
  }
}

async function sendOne(file) {
  const id = randomId(8);
  const row = transferRow(file.name, file.size, 'sending');
  const started = performance.now();

  state.dc.send(JSON.stringify({
    t: 'file-start', id, name: file.name, size: file.size, mime: file.type || 'application/octet-stream',
  }));

  let offset = 0;
  while (offset < file.size) {
    if (!isLinkOpen()) {
      row.fail('connection lost');
      return;
    }
    if (state.dc.bufferedAmount > HIGH_WATER) await drain();
    const slice = file.slice(offset, offset + CHUNK);
    const buf = await slice.arrayBuffer();
    state.dc.send(buf);
    offset += buf.byteLength;
    row.progress(offset, file.size, started);
  }

  const hash = await sha256Hex(file);
  state.dc.send(JSON.stringify({ t: 'file-end', id, size: file.size, hash }));
  row.done(hash ? 'sent · SHA-256 sent for checking' : 'sent');
}

/* -------------------------------------------------------- file receiving */

function beginReceive(msg) {
  if (state.incoming) cancelReceive();
  state.incoming = {
    id: msg.id,
    name: msg.name || 'file',
    size: Number(msg.size) || 0,
    mime: msg.mime || 'application/octet-stream',
    chunks: [],
    received: 0,
    started: performance.now(),
    row: transferRow(msg.name || 'file', Number(msg.size) || 0, 'receiving'),
  };
}

function handleChunk(buf) {
  const inc = state.incoming;
  if (!inc) return;
  inc.chunks.push(buf);
  inc.received += buf.byteLength;
  inc.row.progress(inc.received, inc.size, inc.started);
}

async function finishReceive(msg) {
  const inc = state.incoming;
  if (!inc || (msg.id && inc.id !== msg.id)) return;
  state.incoming = null;

  const blob = new Blob(inc.chunks, { type: inc.mime });
  const url = URL.createObjectURL(blob);
  let verified = null;
  if (msg.hash && crypto.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      verified = hex === msg.hash;
    } catch {
      verified = null;
    }
  }
  inc.row.finish(url, inc.name, verified);
}

function cancelReceive() {
  const inc = state.incoming;
  if (!inc) return;
  state.incoming = null;
  inc.row.fail('cancelled by sender');
}

/* ---------------------------------------------------------- file picking */

el.dropZone.addEventListener('click', () => el.fileInput.click());
el.dropZone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    el.fileInput.click();
  }
});
el.fileInput.addEventListener('change', () => {
  sendFiles(el.fileInput.files);
  el.fileInput.value = '';
});

['dragenter', 'dragover'].forEach((evt) =>
  el.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    el.dropZone.classList.add('over');
  })
);
['dragleave', 'drop'].forEach((evt) =>
  el.dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    el.dropZone.classList.remove('over');
  })
);
el.dropZone.addEventListener('drop', (e) => {
  if (e.dataTransfer && e.dataTransfer.files.length) sendFiles(e.dataTransfer.files);
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

/* --------------------------------------------------------- media toggles */

function syncMediaButtons() {
  const hasMic = !!(state.stream && state.stream.getAudioTracks()[0]);
  const hasCam = !!(state.stream && state.stream.getVideoTracks()[0]);
  el.micBtn.disabled = !hasMic;
  el.camBtn.disabled = !hasCam;
  el.micBtn.classList.toggle('off', !state.micOn);
  el.camBtn.classList.toggle('off', !state.camOn);
  el.micBtn.title = hasMic
    ? (state.micOn ? 'Mute microphone' : 'Unmute microphone')
    : 'No microphone — see the notice';
  el.camBtn.title = hasCam
    ? (state.camOn ? 'Turn camera off' : 'Turn camera on')
    : 'No camera — see the notice';
}

function toggleMic() {
  const track = state.stream && state.stream.getAudioTracks()[0];
  if (!track) {
    // Say it once, with the reason — not on every click.
    if (state.mediaBlocked) showMediaBanner(state.mediaBlocked);
    return;
  }
  state.micOn = !state.micOn;
  track.enabled = state.micOn;
  syncMediaButtons();
}

function toggleCam() {
  const track = state.stream && state.stream.getVideoTracks()[0];
  if (!track) {
    if (state.mediaBlocked) showMediaBanner(state.mediaBlocked);
    return;
  }
  state.camOn = !state.camOn;
  track.enabled = state.camOn;
  el.localVideo.classList.toggle('cam-off', !state.camOn);
  syncMediaButtons();
}

el.micBtn.addEventListener('click', toggleMic);
el.camBtn.addEventListener('click', toggleCam);
el.leaveBtn.addEventListener('click', leave);

/* ---------------------------------------------------------------- leave */

async function leave() {
  if (!state.joined) return;
  state.joined = false;
  const { room, me } = state;
  teardownPeer();
  if (state.es) {
    state.es.close();
    state.es = null;
  }
  if (state.stream) {
    for (const t of state.stream.getTracks()) t.stop();
    state.stream = null;
  }
  el.localVideo.srcObject = null;
  el.transfers.innerHTML = '';
  el.chatLog.innerHTML = '';
  el.roomChip.hidden = true;
  el.joinScreen.hidden = false;
  setStatus('idle', 'not connected');
  el.joinNote.textContent = '';
  try {
    await fetch('/leave', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room, peer: me }),
    });
  } catch { /* best effort */ }
}

window.addEventListener('beforeunload', () => {
  if (state.joined && navigator.sendBeacon) {
    navigator.sendBeacon('/leave', new Blob([JSON.stringify({ room: state.room, peer: state.me })], { type: 'application/json' }));
  }
});

/* ------------------------------------------------------------------ boot */

el.joinBtn.addEventListener('click', join);
el.roomInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') join();
});
el.roomInput.addEventListener('input', () => {
  el.roomInput.value = normalizeRoom(el.roomInput.value);
});
el.newRoom.addEventListener('click', () => {
  el.roomInput.value = randomId(6);
  el.roomInput.focus();
});
el.copyRoom.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(el.roomCode.textContent);
    el.copyRoom.textContent = 'copied';
    setTimeout(() => { el.copyRoom.textContent = 'copy'; }, 1200);
  } catch {
    systemMessage(`Room code: ${el.roomCode.textContent}`);
  }
});

el.bannerReload.addEventListener('click', () => location.reload());

if (!window.isSecureContext) {
  el.secureNote.hidden = false;
  el.secureNote.textContent =
    `Camera and microphone are blocked on ${location.host}: browsers only allow them on localhost or HTTPS. ` +
    'Chat and files work anyway. For video, open localhost on the server machine, or run scripts/make-cert.sh and reload over HTTPS.';
}
el.roomInput.value = randomId(6);
setStatus('idle', 'not connected');

// Debug handle: inspect state, or drive the data layer from the console.
window.__localcall = { state, sendFiles, handleControl, handleChunk, addChat, systemMessage };
