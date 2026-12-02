// Signaling through public WebTorrent trackers (DESIGN.md §5).
//
// Peers announce on an info-hash derived from the topic; the tracker forwards
// our SDP offers to random peers in that swarm and relays their answers back.
// Trackers see IPs, SDPs and which topics we join, never content.
//
// Discovery interface: join(topic), leave(topic), stop(), status(),
// events 'peer' (peer, topic) and 'status'.
//
// To avoid glare (both sides dialing at once), the peer with the smaller
// tracker peer id always initiates: we only answer offers from smaller ids and
// only accept answers from larger ids. Our offers that reach a smaller peer
// simply go unanswered and expire.

import { Emitter } from '../core/emitter.js';
import { randomId } from '../core/encoding.js';

export const DEFAULT_TRACKERS = [
  'wss://tracker.webtorrent.dev',
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.files.fm:7073/announce',
];

const DEFAULT_MIN_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 120_000;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
const MAX_TRACKER_MESSAGE_CHARS = 256 * 1024;

const isTrackerId = (v) => typeof v === 'string' && v.length === 20;

/** 20-character info-hash for a topic: first 20 hex chars of SHA-1. */
export async function infoHashFor(topic) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(topic)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}

export class TrackerSignaling extends Emitter {
  #createPeer;
  #canConnect;
  #namespace;
  #trackerUrls;
  #offersPerAnnounce;
  #minInterval;
  #sockets = new Map(); // url -> socket state
  #rooms = new Map(); // topic -> { topic, infoHash, timers: Map(url -> timeout), announced: Set(url) }
  #pending = new Map(); // offer id -> { peer, room }
  #peers = new Map(); // remote tracker peer id -> Peer
  #stopped = false;

  /**
   * @param {object}   options
   * @param {Function} options.createPeer        ({ initiator }) => Peer
   * @param {Function} [options.canConnect]      () => boolean
   * @param {string}   [options.namespace]
   * @param {string[]} [options.trackers]        ws(s):// URLs
   * @param {number}   [options.offersPerAnnounce]
   * @param {number}   [options.minAnnounceInterval]  ms; lower only in tests
   */
  constructor({
    createPeer,
    canConnect = () => true,
    namespace = 'p2p-social/v1',
    trackers = DEFAULT_TRACKERS,
    offersPerAnnounce = 3,
    minAnnounceInterval = DEFAULT_MIN_INTERVAL_MS,
  }) {
    super();
    this.peerId = randomId(20);
    this.#createPeer = createPeer;
    this.#canConnect = canConnect;
    this.#namespace = namespace;
    this.#trackerUrls = [...new Set(trackers)];
    this.#offersPerAnnounce = offersPerAnnounce;
    this.#minInterval = minAnnounceInterval;
  }

  /** [{ url, state: 'connecting' | 'open' | 'closed', error }] */
  status() {
    const joining = !this.#stopped && this.#rooms.size > 0;
    return this.#trackerUrls.map((url) => {
      const socket = this.#sockets.get(url);
      return { url, state: socket?.state ?? (joining ? 'connecting' : 'closed'), error: socket?.error ?? null };
    });
  }

  async join(topic) {
    if (this.#stopped || this.#rooms.has(topic)) return;
    const room = { topic, infoHash: null, timers: new Map(), announced: new Set() };
    this.#rooms.set(topic, room);
    room.infoHash = await infoHashFor(`${this.#namespace}/${topic}`);
    if (this.#rooms.get(topic) !== room) return; // left while hashing
    for (const url of this.#trackerUrls) {
      const socket = this.#sockets.get(url);
      if (!socket) this.#connect(url);
      else if (socket.state === 'open') this.#announce(socket, room);
    }
  }

  /** Stop announcing a topic. Established connections stay open. */
  leave(topic) {
    const room = this.#rooms.get(topic);
    if (!room) return;
    this.#rooms.delete(topic);
    for (const timer of room.timers.values()) clearTimeout(timer);
    for (const [offerId, pending] of this.#pending) {
      if (pending.room === room) {
        this.#pending.delete(offerId);
        pending.peer.close();
      }
    }
    if (room.infoHash) {
      for (const socket of this.#sockets.values()) {
        if (room.announced.has(socket.url)) {
          this.#send(socket, { action: 'announce', info_hash: room.infoHash, peer_id: this.peerId, numwant: 0, event: 'stopped' });
        }
      }
    }
  }

  stop() {
    for (const topic of [...this.#rooms.keys()]) this.leave(topic);
    this.#stopped = true;
    for (const socket of this.#sockets.values()) {
      clearTimeout(socket.reconnectTimer);
      socket.ws?.close();
    }
    this.#sockets.clear();
    this.emit('status');
  }

  // ------------------------------------------------------------ sockets

  #connect(url) {
    const socket = this.#sockets.get(url) ?? { url, ws: null, state: 'connecting', error: null, retries: 0, interval: this.#minInterval, reconnectTimer: null };
    this.#sockets.set(url, socket);
    socket.state = 'connecting';
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      socket.error = String(err?.message ?? err);
      return this.#scheduleReconnect(socket);
    }
    socket.ws = ws;
    ws.onopen = () => {
      socket.state = 'open';
      socket.error = null;
      socket.retries = 0;
      this.emit('status');
      for (const room of this.#rooms.values()) {
        room.announced.delete(url); // a new connection needs a fresh 'started'
        if (room.infoHash) this.#announce(socket, room);
      }
    };
    ws.onmessage = (event) => this.#onMessage(socket, event.data);
    ws.onerror = () => {
      socket.error = 'connection error';
    };
    ws.onclose = () => {
      if (socket.ws !== ws) return;
      socket.ws = null;
      for (const room of this.#rooms.values()) clearTimeout(room.timers.get(url));
      if (!this.#stopped) this.#scheduleReconnect(socket);
    };
    this.emit('status');
  }

  #scheduleReconnect(socket) {
    socket.state = 'closed';
    this.emit('status');
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** socket.retries++) * (0.75 + Math.random() / 2);
    socket.reconnectTimer = setTimeout(() => !this.#stopped && this.#connect(socket.url), delay);
  }

  #send(socket, msg) {
    if (socket.ws?.readyState === 1) socket.ws.send(JSON.stringify(msg));
  }

  // ------------------------------------------------------------ announcing

  async #announce(socket, room) {
    clearTimeout(room.timers.get(socket.url));
    const count = this.#canConnect() ? this.#offersPerAnnounce : 0;
    const offers = (await Promise.all(Array.from({ length: count }, () => this.#createOffer(room)))).filter(Boolean);
    if (this.#rooms.get(room.topic) !== room || socket.ws?.readyState !== 1) {
      for (const { offer_id: id } of offers) this.#pending.get(id)?.peer.close();
      return;
    }
    const first = !room.announced.has(socket.url);
    room.announced.add(socket.url);
    this.#send(socket, {
      action: 'announce',
      info_hash: room.infoHash,
      peer_id: this.peerId,
      numwant: offers.length,
      offers,
      ...(first ? { event: 'started' } : {}),
    });
    // Announce at the minimum interval until we have a connection, then follow the tracker.
    const interval = this.#peers.size === 0 ? this.#minInterval : socket.interval;
    room.timers.set(socket.url, setTimeout(() => this.#announce(socket, room), interval));
  }

  async #createOffer(room) {
    const peer = this.#createPeer({ initiator: true });
    const offerId = randomId(20);
    this.#pending.set(offerId, { peer, room });
    // Unanswered offers expire through the peer's own connect timeout.
    peer.on('close', () => this.#pending.get(offerId)?.peer === peer && this.#pending.delete(offerId));
    try {
      return { offer_id: offerId, offer: await peer.createOffer() };
    } catch {
      peer.close();
      return null;
    }
  }

  // ------------------------------------------------------------ incoming

  #onMessage(socket, data) {
    if (typeof data !== 'string' || data.length > MAX_TRACKER_MESSAGE_CHARS) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg === null || typeof msg !== 'object') return;
    if (msg['failure reason']) {
      socket.error = String(msg['failure reason']).slice(0, 200);
      this.emit('status');
      return;
    }
    if (Number.isFinite(msg.interval)) {
      socket.interval = Math.min(MAX_INTERVAL_MS, Math.max(this.#minInterval, msg.interval * 1000));
    }
    if (msg.action !== 'announce' || !isTrackerId(msg.peer_id) || msg.peer_id === this.peerId) return;
    const room = [...this.#rooms.values()].find((r) => r.infoHash && r.infoHash === msg.info_hash);
    if (!room) return;
    if (msg.offer && isTrackerId(msg.offer_id)) this.#onOffer(socket, room, msg);
    else if (msg.answer && isTrackerId(msg.offer_id)) this.#onAnswer(msg);
  }

  async #onOffer(socket, room, msg) {
    const remote = msg.peer_id;
    if (remote > this.peerId || this.#peers.has(remote) || !this.#canConnect()) return;
    const peer = this.#createPeer({ initiator: false });
    this.#track(remote, peer);
    this.emit('peer', peer, room.topic);
    try {
      const answer = await peer.acceptOffer(msg.offer);
      this.#send(socket, {
        action: 'announce',
        info_hash: room.infoHash,
        peer_id: this.peerId,
        to_peer_id: remote,
        offer_id: msg.offer_id,
        answer,
      });
    } catch {
      peer.close();
    }
  }

  async #onAnswer(msg) {
    const pending = this.#pending.get(msg.offer_id);
    const remote = msg.peer_id;
    if (!pending || remote < this.peerId) return;
    this.#pending.delete(msg.offer_id);
    if (this.#peers.has(remote) || !this.#canConnect()) {
      pending.peer.close();
      return;
    }
    this.#track(remote, pending.peer);
    this.emit('peer', pending.peer, pending.room.topic);
    try {
      await pending.peer.acceptAnswer(msg.answer);
    } catch {
      pending.peer.close();
    }
  }

  #track(remote, peer) {
    this.#peers.set(remote, peer);
    peer.on('close', () => this.#peers.get(remote) === peer && this.#peers.delete(remote));
  }
}
