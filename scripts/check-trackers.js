// Check WebTorrent trackers with a full signaling round trip (needs internet):
// two simulated peers join a fresh room; one sends an offer through the
// tracker, the other answers through it. A tracker that accepts connections
// but doesn't relay fails. Uses the same messages as tracker-signaling.js.
//
//   npm run check:trackers                    the built-in list and public/trackers.json
//   npm run check:trackers -- --candidates    also the community list (ngosang/trackerslist)
//   npm run check:trackers -- wss://a wss://b just these
//
// Exits 1 if a tracker in the built-in or site list fails.

import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_TRACKERS } from '../src/net/tracker-signaling.js';
import { normalizeTrackerUrl } from '../src/net/tracker-book.js';

const SITE_LIST = new URL('../public/trackers.json', import.meta.url);
const COMMUNITY_LIST = 'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_all_ws.txt';
const STEP_MS = 8000;

const randomTrackerId = () => randomBytes(15).toString('base64').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 20);

function client(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else inbox.push(msg);
  };
  const next = (match, label) =>
    new Promise((resolve, reject) => {
      const i = inbox.findIndex(match);
      if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
      waiters.push({ match, resolve });
      setTimeout(() => reject(new Error(`no ${label}`)), STEP_MS);
    });
  const open = new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('connection failed'));
    setTimeout(() => reject(new Error('connection timed out')), STEP_MS);
  });
  return { ws, open, next, send: (msg) => ws.send(JSON.stringify(msg)) };
}

async function check(url) {
  const started = Date.now();
  const infoHash = createHash('sha1').update(`check/${randomTrackerId()}`).digest('hex').slice(0, 20);
  const [idA, idB, offerId] = [randomTrackerId(), randomTrackerId(), randomTrackerId()];
  const a = client(url);
  const b = client(url);
  const reply = (msg) => msg['failure reason'] || (msg.action === 'announce' && msg.info_hash === infoHash && !msg.offer && !msg.answer);
  const announce = async (peer, peerId) => {
    peer.send({ action: 'announce', info_hash: infoHash, peer_id: peerId, numwant: 0, offers: [], event: 'started' });
    const msg = await peer.next(reply, 'announce reply');
    if (msg['failure reason']) throw new Error(`refused: ${msg['failure reason']}`);
  };
  try {
    await Promise.all([a.open, b.open]);
    await announce(b, idB);
    await announce(a, idA);
    const sdp = 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n';
    a.send({ action: 'announce', info_hash: infoHash, peer_id: idA, numwant: 1, offers: [{ offer_id: offerId, offer: { type: 'offer', sdp } }] });
    await b.next((m) => m.offer && m.offer_id === offerId && m.peer_id === idA, 'offer relayed');
    b.send({ action: 'announce', info_hash: infoHash, peer_id: idB, to_peer_id: idA, offer_id: offerId, answer: { type: 'answer', sdp } });
    await a.next((m) => m.answer && m.offer_id === offerId, 'answer relayed');
    return { url, ok: true, ms: Date.now() - started };
  } catch (err) {
    return { url, ok: false, error: err.message };
  } finally {
    a.ws.close();
    b.ws.close();
  }
}

async function communityList() {
  const res = await fetch(COMMUNITY_LIST);
  if (!res.ok) throw new Error(`community list: HTTP ${res.status}`);
  return (await res.text()).split('\n').map((line) => line.trim()).filter(Boolean);
}

async function main() {
  const args = process.argv.slice(2);
  const named = args.filter((a) => !a.startsWith('--'));
  const site = JSON.parse(await readFile(SITE_LIST, 'utf8')).trackers;
  const listed = new Set((named.length ? named : [...DEFAULT_TRACKERS, ...site]).map((u) => normalizeTrackerUrl(u) ?? u));
  const candidates = new Set();
  if (args.includes('--candidates')) {
    for (const url of await communityList()) {
      const normal = normalizeTrackerUrl(url);
      if (normal && !listed.has(normal)) candidates.add(normal);
    }
  }
  const results = await Promise.all([...listed, ...candidates].map(check));
  for (const r of results) {
    const tag = candidates.has(r.url) ? ' (candidate)' : '';
    console.log(`${r.ok ? '✔' : '✘'} ${r.url}${tag}  ${r.ok ? `${r.ms} ms` : r.error}`);
  }
  const failed = results.filter((r) => !r.ok && listed.has(r.url));
  if (failed.length) console.log(`\n${failed.length} listed tracker(s) failed.`);
  return failed.length === 0;
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
