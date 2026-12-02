// Signaling between tabs of the same browser over BroadcastChannel.
// For development and testing (with ?profile=<name> giving each tab its own identity).
//
// Discovery interface (DESIGN.md §5): join(topic), leave(topic), stop(),
// and the 'peer' (peer, topic) event for every connection it starts.
//
// Protocol, one BroadcastChannel per topic:
//   hello                        announce ourselves (on join and periodically)
//   here   { to }                reply to hello, so newcomers learn who's there
//   offer  { to, description }   the smaller id initiates, so a pair connects once
//   answer { to, description }

import { Emitter } from '../core/emitter.js';
import { randomId } from '../core/encoding.js';

const ANNOUNCE_INTERVAL_MS = 15_000;

export class LocalSignaling extends Emitter {
  #createPeer;
  #canConnect;
  #namespace;
  #rooms = new Map(); // topic -> { topic, channel, peers: Map(remoteId -> Peer), timer }

  /**
   * @param {object}   options
   * @param {Function} options.createPeer   ({ initiator }) => Peer
   * @param {Function} [options.canConnect] () => boolean, false when at the connection limit
   * @param {string}   [options.namespace]  separates apps or test runs
   */
  constructor({ createPeer, canConnect = () => true, namespace = 'p2p-social/v1' }) {
    super();
    this.id = randomId(20);
    this.#createPeer = createPeer;
    this.#canConnect = canConnect;
    this.#namespace = namespace;
  }

  join(topic) {
    if (this.#rooms.has(topic)) return;
    const room = { topic, channel: new BroadcastChannel(`${this.#namespace}/${topic}`), peers: new Map(), timer: null };
    room.channel.onmessage = (event) => this.#onMessage(room, event.data);
    room.timer = setInterval(() => this.#post(room, { type: 'hello' }), ANNOUNCE_INTERVAL_MS);
    this.#rooms.set(topic, room);
    this.#post(room, { type: 'hello' });
  }

  /** Stop signaling for a topic. Established connections stay open. */
  leave(topic) {
    const room = this.#rooms.get(topic);
    if (!room) return;
    clearInterval(room.timer);
    room.channel.close();
    for (const peer of room.peers.values()) if (!peer.isOpen) peer.close();
    this.#rooms.delete(topic);
  }

  stop() {
    for (const topic of [...this.#rooms.keys()]) this.leave(topic);
  }

  #post(room, msg) {
    room.channel.postMessage({ ...msg, from: this.id });
  }

  async #onMessage(room, msg) {
    if (msg === null || typeof msg !== 'object' || typeof msg.from !== 'string' || msg.from === this.id) return;
    if (msg.to !== undefined && msg.to !== this.id) return;
    switch (msg.type) {
      case 'hello':
        this.#post(room, { type: 'here', to: msg.from });
        return this.#maybeConnect(room, msg.from);
      case 'here':
        return this.#maybeConnect(room, msg.from);
      case 'offer':
        return this.#onOffer(room, msg);
      case 'answer':
        return this.#onAnswer(room, msg);
    }
  }

  async #maybeConnect(room, remote) {
    if (this.id > remote || room.peers.has(remote) || !this.#canConnect()) return;
    const peer = this.#startPeer(room, remote, true);
    try {
      this.#post(room, { type: 'offer', to: remote, description: await peer.createOffer() });
    } catch {
      peer.close();
    }
  }

  async #onOffer(room, msg) {
    if (room.peers.has(msg.from) || !this.#canConnect()) return;
    const peer = this.#startPeer(room, msg.from, false);
    try {
      this.#post(room, { type: 'answer', to: msg.from, description: await peer.acceptOffer(msg.description) });
    } catch {
      peer.close();
    }
  }

  async #onAnswer(room, msg) {
    const peer = room.peers.get(msg.from);
    if (!peer?.initiator) return;
    try {
      await peer.acceptAnswer(msg.description);
    } catch {
      peer.close();
    }
  }

  #startPeer(room, remote, initiator) {
    const peer = this.#createPeer({ initiator });
    room.peers.set(remote, peer);
    peer.on('close', () => room.peers.get(remote) === peer && room.peers.delete(remote));
    this.emit('peer', peer, room.topic);
    return peer;
  }
}
