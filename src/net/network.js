// Wires discovery mechanisms to the swarm: creates peers, enforces the
// connection limit, and hands every peer that opens to the swarm.
//
// Events: 'status' when a discovery mechanism is switched on or off.

import { Emitter } from '../core/emitter.js';
import { Peer, DEFAULT_ICE_SERVERS } from './peer.js';
import { LocalSignaling } from './local-signaling.js';
import { encodeSignal, decodeSignal } from './manual-signaling.js';

const DEFAULT_MAX_PEERS = 30;
const GLOBAL_TOPIC = 'global';
// People copy invite codes back and forth by hand; give them time.
const MANUAL_CONNECT_TIMEOUT_MS = 15 * 60_000;

export class Network extends Emitter {
  #swarm;
  #maxPeers;
  #iceServers;
  #namespace;
  #pending = new Set(); // peers created but not open yet
  #local = null;

  /**
   * @param {object} options
   * @param {Swarm}  options.swarm
   * @param {number} [options.maxPeers]   limit on open + connecting peers
   * @param {Array}  [options.iceServers]
   * @param {string} [options.namespace]  separates networks (see DESIGN.md §13)
   */
  constructor({ swarm, maxPeers = DEFAULT_MAX_PEERS, iceServers = DEFAULT_ICE_SERVERS, namespace = 'p2p-social/v1' }) {
    super();
    this.#swarm = swarm;
    this.#maxPeers = maxPeers;
    this.#iceServers = iceServers;
    this.#namespace = namespace;
  }

  canConnect = () => this.#swarm.size + this.#pending.size < this.#maxPeers;

  get localEnabled() {
    return this.#local !== null;
  }

  // ------------------------------------------------------------ tabs (BroadcastChannel)

  enableLocal() {
    if (this.#local) return;
    this.#local = new LocalSignaling({
      createPeer: ({ initiator }) => this.#createPeer({ initiator }),
      canConnect: this.canConnect,
      namespace: this.#namespace,
    });
    this.#local.on('peer', (peer, topic) => this.#adopt(peer, 'local', topic));
    this.#local.join(GLOBAL_TOPIC);
    this.emit('status');
  }

  disableLocal() {
    if (!this.#local) return;
    this.#local.stop();
    this.#local = null;
    this.emit('status');
  }

  // ------------------------------------------------------------ invite codes

  /**
   * Start a manual connection. Returns { code, complete(replyCode), cancel() }:
   * send `code` to the other person, then pass their reply code to complete().
   */
  async createInvite() {
    const peer = this.#createPeer({ initiator: true, connectTimeout: MANUAL_CONNECT_TIMEOUT_MS });
    this.#adopt(peer, 'manual', null);
    try {
      const code = await encodeSignal(await peer.createOffer());
      return {
        code,
        peer,
        complete: async (replyCode) => {
          await peer.acceptAnswer(await decodeSignal(replyCode, 'answer'));
        },
        cancel: () => peer.close(),
      };
    } catch (err) {
      peer.close();
      throw err;
    }
  }

  /** Accept someone's invite code. Returns { code } to send back to them. */
  async acceptInvite(inviteCode) {
    const offer = await decodeSignal(inviteCode, 'offer');
    const peer = this.#createPeer({ initiator: false, connectTimeout: MANUAL_CONNECT_TIMEOUT_MS });
    this.#adopt(peer, 'manual', null);
    try {
      return { code: await encodeSignal(await peer.acceptOffer(offer)), peer };
    } catch (err) {
      peer.close();
      throw err;
    }
  }

  // ------------------------------------------------------------ lifecycle

  stop() {
    this.disableLocal();
    for (const peer of [...this.#pending]) peer.close();
  }

  #createPeer({ initiator, connectTimeout }) {
    return new Peer({ initiator, iceServers: this.#iceServers, connectTimeout });
  }

  #adopt(peer, source, topic) {
    peer.source = source;
    peer.topic = topic;
    this.#pending.add(peer);
    peer.on('open', () => {
      this.#pending.delete(peer);
      this.#swarm.add(peer);
    });
    peer.on('close', () => this.#pending.delete(peer));
  }
}
