// Signaling through public WebTorrent trackers (DESIGN.md §5).
//
// Peers announce on an info-hash derived from the topic; the tracker forwards
// our SDP offers to random peers in that swarm and relays their answers back.
// Trackers see IPs, SDPs and which topics we join, never content.
//
// Discovery interface: join(topic), leave(topic), stop(), status(),
// events 'peer' (peer, topic) and 'status'. Also setTrackers(urls), to change
// the trackers while running, and 'health' (url, ok): true when a tracker
// answers its first announce on a connection, false when a connection attempt
// fails or the tracker refuses us (TrackerBook keeps the score).
//
// Offers are expensive (one RTCPeerConnection and ICE gathering each), so a
// room only makes them when its `demand` says it needs peers and the tracker
// reports somebody else in the room. Rooms that need nobody still announce
// without offers, so others can find us.
//
// Either side may dial. If both dial each other at once (glare), both keep the
// connection initiated by the smaller tracker peer id.

import { Emitter } from '../core/emitter.js';
import { randomId } from '../core/encoding.js';

// The built-in floor of the tracker list. TrackerBook adds the site's
// trackers.json and trackers learned from peers (DESIGN.md §5.1). Keep these
// in public/trackers.json too, and check both with `npm run check:trackers`.
export const DEFAULT_TRACKERS = [
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.webtorrent.dev',
  'wss://open.ftorrent.com',
  'wss://tracker.novage.com.ua',
];

const DEFAULT_MIN_INTERVAL_MS = 30_000;
const MAX_INTERVAL_MS = 120_000;
const RECONNECT_BASE_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
// A tracker behind a firewall that drops packets can leave a socket
// "connecting" for minutes; give up sooner, so it counts as down.
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_TRACKER_MESSAGE_CHARS = 256 * 1024;
const MAX_PENDING_OFFERS = 30;
const REANNOUNCE_DELAY_MS = 250;

const isTrackerId = (v) => typeof v === 'string' && v.length === 20;

/** 20-character info-hash for a topic: first 20 hex chars of SHA-1. */
export async function infoHashFor(topic) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', new TextEncoder().encode(topic)));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}

export class TrackerSignaling extends Emitter {
  #createPeer;
  #canConnect;
  #demand;
  #makeRoom;
  #namespace;
  #trackerUrls;
  #minInterval;
  #sockets = new Map(); // url -> socket state
  // topic -> { topic, infoHash, timers: Map(url -> timeout), announced: Set(url),
  //            others: Map(url -> other peers in the room, as last reported),
  //            lastOffers: Map(url -> offers sent in our last announce) }
  #rooms = new Map();
  #pending = new Map(); // offer id -> { peer, room }
  #peers = new Map(); // remote tracker peer id (or topic + id, see `separate`) -> Peer
  #separate;
  #stopped = false;

  /**
   * @param {object}   options
   * @param {Function} options.createPeer        ({ initiator }) => Peer
   * @param {Function} [options.canConnect]      () => boolean: room for one more connection
   * @param {Function} [options.demand]          (topic) => offers this room wants now (0 = enough peers)
   * @param {Function} [options.makeRoom]        (topic) => void: called when a room wants peers
   *                                             but canConnect() is false (e.g. to evict one)
   * @param {string}   [options.namespace]
   * @param {string[]} [options.trackers]        ws(s):// URLs
   * @param {Function} [options.separate]        (topic) => true for rooms whose connections are kept
   *                                             apart: one there even to a peer we're already connected to
   * @param {number}   [options.offersPerAnnounce]  default demand of every room
   * @param {number}   [options.minAnnounceInterval]  ms; lower only in tests
   */
  constructor({
    createPeer,
    canConnect = () => true,
    offersPerAnnounce = 3,
    demand = () => offersPerAnnounce,
    makeRoom = () => {},
    separate = () => false,
    namespace = 'p2p-social/v1',
    trackers = DEFAULT_TRACKERS,
    minAnnounceInterval = DEFAULT_MIN_INTERVAL_MS,
  }) {
    super();
    this.peerId = randomId(20);
    this.#createPeer = createPeer;
    this.#canConnect = canConnect;
    this.#demand = demand;
    this.#makeRoom = makeRoom;
    this.#separate = separate;
    this.#namespace = namespace;
    this.#trackerUrls = [...new Set(trackers)];
    this.#minInterval = minAnnounceInterval;
  }

  /** Topics currently joined. */
  topics() {
    return [...this.#rooms.keys()];
  }

  /**
   * Other peers in a room, as the trackers last reported (the largest count
   * across trackers), or null before any tracker has answered.
   */
  occupancy(topic) {
    const room = this.#rooms.get(topic);
    if (!room || room.others.size === 0) return null;
    const counts = [...room.others.values()].filter(Number.isFinite);
    return counts.length ? Math.max(...counts) : null;
  }

  /** [{ url, state: 'connecting' | 'open' | 'closed', error }] */
  status() {
    const joining = !this.#stopped && this.#rooms.size > 0;
    return this.#trackerUrls.map((url) => {
      const socket = this.#sockets.get(url);
      return { url, state: socket?.state ?? (joining ? 'connecting' : 'closed'), error: socket?.error ?? null };
    });
  }

  /**
   * Change the trackers: connect to new ones (if any room is joined), and say
   * 'stopped' to and disconnect from those no longer listed. Rooms and
   * established peer connections are kept.
   */
  setTrackers(urls) {
    if (this.#stopped) return;
    const next = [...new Set(urls)];
    const removed = this.#trackerUrls.filter((url) => !next.includes(url));
    const added = next.filter((url) => !this.#trackerUrls.includes(url));
    if (!removed.length && !added.length) return;
    this.#trackerUrls = next;
    for (const url of removed) this.#disconnect(url);
    if (this.#rooms.size > 0) for (const url of added) this.#connect(url);
    this.emit('status');
  }

  async join(topic) {
    if (this.#stopped || this.#rooms.has(topic)) return;
    const room = { topic, infoHash: null, timers: new Map(), announced: new Set(), others: new Map(), lastOffers: new Map() };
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
      const ws = socket.ws;
      socket.ws = null; // closing on purpose: not the tracker's failure
      ws?.close();
    }
    this.#sockets.clear();
    this.emit('status');
  }

  // ------------------------------------------------------------ sockets

  #connect(url) {
    const socket = this.#sockets.get(url) ?? { url, ws: null, state: 'connecting', error: null, retries: 0, interval: this.#minInterval, reconnectTimer: null };
    this.#sockets.set(url, socket);
    socket.state = 'connecting';
    socket.answered = false; // whether this connection has answered an announce yet
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      socket.error = String(err?.message ?? err);
      this.emit('health', url, false);
      return this.#scheduleReconnect(socket);
    }
    socket.ws = ws;
    // The connection is gone (or never came): once per socket, however we learn it.
    const lost = () => {
      clearTimeout(connectTimer);
      if (socket.ws !== ws) return;
      socket.ws = null;
      for (const room of this.#rooms.values()) clearTimeout(room.timers.get(url));
      // A connection that never answered counts against the tracker; one that
      // worked and later dropped doesn't (the reconnect will tell).
      if (!socket.answered) this.emit('health', url, false);
      if (!this.#stopped) this.#scheduleReconnect(socket);
    };
    // Give up on a socket still connecting. Not every WebSocket reports a
    // close after a failed connection (Node 22 reports only the error).
    const abandon = (error) => {
      socket.error = error;
      lost();
      try {
        ws.close();
      } catch {}
    };
    const connectTimer = setTimeout(() => ws.readyState === 0 && abandon('connection timed out'), CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(connectTimer);
      if (socket.ws !== ws) return; // given up on, or no longer listed
      socket.state = 'open';
      socket.error = null;
      socket.retries = 0;
      this.emit('status');
      for (const room of this.#rooms.values()) {
        room.announced.delete(url); // a new connection needs a fresh 'started'
        room.others.delete(url);
        if (room.infoHash) this.#announce(socket, room);
      }
    };
    ws.onmessage = (event) => socket.ws === ws && this.#onMessage(socket, event.data);
    ws.onerror = () => {
      if (ws.readyState === 0) abandon('connection error');
      else socket.error = 'connection error';
    };
    ws.onclose = lost;
    this.emit('status');
  }

  /** Leave a tracker that is no longer listed: say 'stopped' in every room, then close. */
  #disconnect(url) {
    const socket = this.#sockets.get(url);
    for (const room of this.#rooms.values()) {
      clearTimeout(room.timers.get(url));
      room.timers.delete(url);
      if (socket && room.infoHash && room.announced.has(url)) {
        this.#send(socket, { action: 'announce', info_hash: room.infoHash, peer_id: this.peerId, numwant: 0, event: 'stopped' });
      }
      room.announced.delete(url);
      room.others.delete(url);
      room.lastOffers.delete(url);
    }
    if (!socket) return;
    this.#sockets.delete(url);
    clearTimeout(socket.reconnectTimer);
    const ws = socket.ws;
    socket.ws = null; // its onclose is now a no-op
    ws?.close();
  }

  #scheduleReconnect(socket) {
    socket.state = 'closed';
    this.emit('status');
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** socket.retries++) * (0.75 + Math.random() / 2);
    socket.reconnectTimer = setTimeout(() => !this.#stopped && this.#sockets.get(socket.url) === socket && this.#connect(socket.url), delay);
  }

  #send(socket, msg) {
    if (socket.ws?.readyState === 1) socket.ws.send(JSON.stringify(msg));
  }

  // ------------------------------------------------------------ announcing

  async #announce(socket, room) {
    clearTimeout(room.timers.get(socket.url));
    room.timers.delete(socket.url);
    const demand = Math.max(0, this.#demand(room.topic) | 0);
    // Until this tracker has told us who else is in the room, announce without
    // offers: its reply carries the room size, and we re-announce if needed.
    const others = room.others.get(socket.url);
    let count = others === undefined ? 0 : Math.min(demand, others);
    if (count > 0 && !this.#canConnect()) this.#makeRoom(room.topic);
    if (!this.#canConnect()) count = 0;
    count = Math.max(0, Math.min(count, MAX_PENDING_OFFERS - this.#pending.size));

    const offers = (await Promise.all(Array.from({ length: count }, () => this.#createOffer(room)))).filter(Boolean);
    if (this.#rooms.get(room.topic) !== room || socket.ws?.readyState !== 1) {
      for (const { offer_id: id } of offers) this.#pending.get(id)?.peer.close();
      return;
    }
    const first = !room.announced.has(socket.url);
    room.announced.add(socket.url);
    room.lastOffers.set(socket.url, offers.length);
    this.#send(socket, {
      action: 'announce',
      info_hash: room.infoHash,
      peer_id: this.peerId,
      numwant: offers.length,
      offers,
      ...(first ? { event: 'started' } : {}),
    });
    // Rooms that still need peers announce often; the others follow the tracker.
    const interval = demand > 0 ? this.#minInterval : socket.interval;
    room.timers.set(socket.url, setTimeout(() => this.#announce(socket, room), interval));
  }

  /** A tracker reported the room size: dial now if we held back for lack of information. */
  #onRoomSize(socket, room, others) {
    const before = room.others.get(socket.url);
    room.others.set(socket.url, others);
    this.emit('status');
    if (others === 0 || before === others || room.lastOffers.get(socket.url) > 0) return;
    if (!room.timers.has(socket.url) || this.#demand(room.topic) <= 0) return;
    clearTimeout(room.timers.get(socket.url));
    room.timers.set(socket.url, setTimeout(() => this.#announce(socket, room), REANNOUNCE_DELAY_MS));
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
      if (!socket.answered) this.emit('health', socket.url, false);
      this.emit('status');
      return;
    }
    if (Number.isFinite(msg.interval)) {
      socket.interval = Math.min(MAX_INTERVAL_MS, Math.max(this.#minInterval, msg.interval * 1000));
    }
    if (msg.action !== 'announce') return;
    const room = [...this.#rooms.values()].find((r) => r.infoHash && r.infoHash === msg.info_hash);
    if (!room) return;
    if (msg.offer === undefined && msg.answer === undefined) {
      // The reply to our announce. complete + incomplete counts us too; a
      // tracker that sends no counts is treated as "maybe someone is there".
      const total = (msg.complete ?? NaN) + (msg.incomplete ?? NaN);
      if (!socket.answered) {
        socket.answered = true;
        this.emit('health', socket.url, true);
      }
      this.#onRoomSize(socket, room, Number.isFinite(total) ? Math.max(0, total - 1) : Infinity);
      return;
    }
    if (!isTrackerId(msg.peer_id) || msg.peer_id === this.peerId || !isTrackerId(msg.offer_id)) return;
    if (msg.offer) this.#onOffer(socket, room, msg);
    else if (msg.answer) this.#onAnswer(msg);
  }

  async #onOffer(socket, room, msg) {
    const remote = msg.peer_id;
    if (this.#peers.has(this.#peerKey(room, remote)) || !this.#canConnect()) return;
    const peer = this.#createPeer({ initiator: false });
    this.#track(this.#peerKey(room, remote), peer);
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
    if (!pending) return;
    this.#pending.delete(msg.offer_id);
    const key = this.#peerKey(pending.room, remote);
    const existing = this.#peers.get(key);
    if (existing) {
      // We answered their offer while they answered ours. Both sides keep the
      // connection initiated by the smaller tracker peer id.
      if (this.peerId < remote && !existing.initiator) {
        existing.close();
      } else {
        pending.peer.close();
        return;
      }
    } else if (!this.#canConnect()) {
      pending.peer.close();
      return;
    }
    this.#track(key, pending.peer);
    this.emit('peer', pending.peer, pending.room.topic);
    try {
      await pending.peer.acceptAnswer(msg.answer);
    } catch {
      pending.peer.close();
    }
  }

  /** Who a connection is to, for deduplication: the remote peer, or the remote in that room for a `separate` one. */
  #peerKey(room, remote) {
    return this.#separate(room.topic) ? `${room.topic}\n${remote}` : remote;
  }

  #track(key, peer) {
    this.#peers.set(key, peer);
    peer.on('close', () => this.#peers.get(key) === peer && this.#peers.delete(key));
  }
}
