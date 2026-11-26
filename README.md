# LocalCall — two-person video call + peer-to-peer file drop

A single small Node server and a plain browser client. Two people join the same
room code, see and hear each other, chat, and send files **directly to each
other**. Nothing is uploaded anywhere: the server only introduces the two
browsers, then gets out of the way.

**No third parties.** No npm packages, no CDN, no external STUN or TURN, no
analytics, no fonts, no images fetched from the internet. The client is three
files served by the same process, and a strict `Content-Security-Policy:
connect-src 'self'` stops the page from talking to anything else. You can prove
it yourself: open DevTools → Network and reload — every request goes to your own
server.

---

## 1. Run it

```bash
node server.js          # or: npm start
```

Then open the printed URL (default <http://localhost:8080>) in **two browser
tabs**, type the same room code in both, and press *Join room*. That is the whole
setup: no accounts, no build step, nothing to install.

Requirements: Node.js 18 or newer. That is all — there is no `npm install`.

## 2. Two devices on the same Wi-Fi

Start the server, note the LAN address it prints (e.g. `http://192.168.1.42:8080`),
and open it on the other device.

**Cameras need a secure context.** Browsers only allow `getUserMedia` on
`localhost` or on HTTPS. Over plain HTTP to a LAN IP the page loads but the
camera is blocked (the app tells you so on the join screen). Two ways round it:

```bash
sh scripts/make-cert.sh 192.168.1.42     # your LAN IP; uses local openssl only
node server.js                            # now serves https:// automatically
```

Accept the self-signed certificate warning once on each device. (The certificate
is generated on your machine; nothing is fetched from a certificate authority.)

The alternative is to run the page on the same machine as the browser
(`localhost`), which is always a secure context.

## 3. Two devices on different networks

Two peers on different home networks usually cannot reach each other directly
without help. This project helps in two ways, both self-hosted:

```bash
STUN=1 node server.js    # also answers STUN binding requests on udp/3478
```

The client then asks the server for its public address, which is enough for
ordinary (cone) NATs. **It is not a relay.** If either side is behind a
symmetric NAT or a firewall that blocks UDP, the connection will fail, and
fixing that needs a TURN relay, which this project deliberately does not
include. See *Limits* below.

For a real deployment, put the server on a host both peers can reach, enable
`STUN=1`, and forward TCP 8080 (or 443) plus UDP 3478.

## 4. How it works

```
browser A ──┬── HTTP(S): static files, SSE event stream, POST /signal ──┬── browser B
            │                        server.js                          │
            └──────────── DTLS-encrypted media + data ──────────────────┘
                          (peer to peer, never via the server)
```

**Signalling.** Each browser opens an SSE stream (`GET /events?room=…&peer=…`)
and posts messages to `POST /signal`. The server keeps a map of rooms, each
holding at most two peers, and forwards whatever one peer sends to the other.
It never parses SDP and never sees media.

**Media.** `getUserMedia` → tracks added to an `RTCPeerConnection`. ICE finds a
path (host candidates on a LAN, server-reflexive ones with `STUN=1`), then audio
and video flow over DTLS-SRTP, which WebRTC mandates — there is no unencrypted
mode.

**Who offers.** Both peers know each other's id, so each computes
`initiator = myId < theirId`. Exactly one side creates offers, which removes
glare entirely. The perfect-negotiation guards (polite/impolite, rollback) are
still in place for any later renegotiation, and ICE candidates that arrive
before the remote description are buffered and flushed afterwards.

**Files and chat** ride one *negotiated* data channel (`id: 0`, created on both
sides), so neither peer depends on the other to open it.

## 5. File transfer protocol

Over that channel, text frames are JSON control messages and binary frames are
payload:

| Frame | Meaning |
| --- | --- |
| `{t:"file-start", id, name, size, mime}` | a file is starting |
| binary frames | 16 KiB chunks, in order, one file at a time |
| `{t:"file-end", id, size, hash}` | done; `hash` is the SHA-256 of the whole file |
| `{t:"chat", text}` | a chat line |
| `{t:"file-cancel", id}` | sender aborted |

Sending pauses when `bufferedAmount` passes 4 MB and resumes below 1 MB, so a
fast disk cannot swamp a slow link. The receiver reassembles the chunks into a
`Blob`, verifies the SHA-256 with `crypto.subtle`, and offers a *Save* link; the
row says `SHA-256 matches` or `MISMATCH`.

Practical limits: one file at a time, and the receiver holds the whole file in
memory while reassembling — keep individual files under about 1 GB.

## 6. Testing

```bash
npm test             # server + data layer + camera-blocked fallback
npm run test:data    # browser: chat + file protocol, chunking, SHA-256, UI state
npm run test:media   # camera blocked: banner text, disabled buttons, no repeated errors
npm run test:e2e     # two real browsers connecting (needs a working network stack)
```

`npm test` and `npm run test:data` pass with no network access. `test:e2e` needs
a machine where Chromium can actually gather ICE candidates; inside a container
with no usable UDP it will report that it never connected.

## 7. Limits — read this before a demo

- **Rooms have no password.** Anyone with the code can join, and the code is
  shown on screen. Fine for a two-person demo; not for anything private.
- **No TURN relay**, so symmetric NAT or strict corporate firewalls will fail.
  That is the cost of using no third-party service.
- **Two people only.** Three or more would need an SFU.
- **No recording**, no screen share, no group chat history. Chat is not stored
  anywhere — it lives only in the tab.
- **The server sees metadata**: room code, peer ids, SDP (which contains IP
  addresses) and ICE candidates. It never sees audio, video or file contents.
- **HTTP by default.** Without `certs/`, the page is plain HTTP, so camera and
  microphone only work on `localhost`. Use the cert script for LAN use.

## 8. Files

```
server.js              HTTP(S) + SSE signalling + optional STUN, zero dependencies
public/index.html      the page
public/style.css       all styling, no external fonts or images
public/app.js          media, negotiation, data channel, file transfer
scripts/make-cert.sh   local self-signed certificate for LAN/HTTPS
test/check.js          server and signalling tests
test/protocol.js       data-layer protocol tests (stand-in transport)
test/media-fallback.js camera-blocked paths: banner, disabled buttons, no chat spam
test/browser.js        two real browsers end to end (needs real ICE)
```

## 9. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Banner: *"Camera blocked: this page is not on a secure address"* | The page is on plain HTTP and not on `localhost`, so the browser hides the camera API entirely. Open `http://localhost:8080` on the machine running the server, or run `scripts/make-cert.sh` and reload over `https://`. Chat and files keep working meanwhile. |
| Banner: *"This browser exposes no camera API"* | `navigator.mediaDevices` is missing — an in-app browser, an old browser, or an embedded frame. Open the URL in Chrome, Edge, Firefox or Safari directly. |
| Banner: *"Camera and microphone permission was refused"* | Allow them from the camera icon in the address bar, then reload. |
| Banner: *"The camera is already in use"* | Another app or tab holds the device. Close it, then reload. |
| Stuck on "connecting…" | No usable ICE path: different networks without `STUN=1`, UDP blocked, or symmetric NAT. Try both devices on the same Wi-Fi first. |
| "Room is full" | Two peers are already in that room — press *New* for a fresh code. |
| Video arrives, no audio | The other side muted the mic track, or the OS blocked the microphone for the browser. |
| Echo | Use headphones; the app relies on the browser's echo cancellation. |
| Files crawl | Check `bufferedAmount` behaviour on a slow link; lower `CHUNK` in `public/app.js` if a device struggles. |

Add `?debug=1` to the URL for a signalling trace in the browser console.
