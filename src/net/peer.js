// One WebRTC connection to one peer. Signaling is non-trickle:
// createOffer/acceptOffer resolve once ICE gathering is complete (or times
// out), so each side sends a single message.
//
// Three ordered, reliable data channels, each with its own send queue:
//   gossip (id 0)  JSON frames of the replication protocol; the connection
//                  lives and dies with it
//   blobs  (id 1)  image transfers (DESIGN.md §7.2), kept apart so a large
//                  download never delays gossip. Small chunks let the two
//                  channels share the connection fairly.
//   chat   (id 2)  conversation traffic (docs/MESSAGING.md §7): strand
//                  replication inside a conversation's own room, encrypted
//                  again under the room key, so it touches neither of the
//                  other two. Nothing uses it yet; it is negotiated here so
//                  that a peer running stage C finds it open rather than
//                  waiting out a timeout (§18).
//
// Events: 'open' (peer), 'message' (string), 'blob-message' (string | ArrayBuffer),
//         'chat-message' (string | ArrayBuffer), 'close' (peer)
// States: 'connecting' -> 'open' -> 'closed'

import { Emitter } from '../core/emitter.js';

// STUN only ever tells a peer its own public mapping, so the two sides of a
// connection need not use the same server: each uses whichever answers it, and
// the candidates meet through signaling. The list is therefore geographically
// spread, so a peer on a network that can't reach one region still gathers a
// server-reflexive candidate. Google is unreachable from mainland China, hence
// the servers below it, which are operated by Chinese companies for their own
// apps (courtesy, no uptime promise). Unreachable entries cost nothing beyond
// ICE_GATHERING_TIMEOUT_MS, since gathering goes ahead with what arrived.
export const DEFAULT_ICE_SERVERS = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
      'stun:stun.miwifi.com:3478',
      'stun:stun.chat.bilibili.com:3478',
      'stun:stun.hitv.com:3478',
      'stun:stun.douyucdn.cn:18000',
    ],
  },
];

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const ICE_GATHERING_TIMEOUT_MS = 3_000;
const DISCONNECTED_GRACE_MS = 8_000; // 'disconnected' can recover by itself
const BUFFER_HIGH = 1024 * 1024;
const BUFFER_LOW = 256 * 1024;
const MAX_SDP_LENGTH = 64 * 1024;

/** Validates an untrusted session description received through signaling. */
export function isSessionDescription(description, type) {
  return (
    description !== null &&
    typeof description === 'object' &&
    description.type === type &&
    typeof description.sdp === 'string' &&
    description.sdp.length <= MAX_SDP_LENGTH &&
    description.sdp.startsWith('v=0')
  );
}

function iceGatheringComplete(pc, timeout) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const finish = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => pc.iceGatheringState === 'complete' && finish();
    // On timeout, go ahead with the candidates gathered so far.
    const timer = setTimeout(finish, timeout);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

/** A data channel plus the frames waiting for room in its send buffer. */
class Outbox {
  queue = [];
  queuedBytes = 0;

  constructor(channel) {
    this.channel = channel;
  }

  push(data) {
    this.queue.push(data);
    this.queuedBytes += typeof data === 'string' ? data.length : data.byteLength;
  }

  /** Send queued frames while the buffer has room. Throws if the channel fails. */
  drain() {
    const { channel } = this;
    if (channel.readyState !== 'open') return;
    while (this.queue.length && channel.bufferedAmount < BUFFER_HIGH) {
      const data = this.queue.shift();
      this.queuedBytes -= typeof data === 'string' ? data.length : data.byteLength;
      channel.send(data);
    }
  }

  /** Bytes waiting to go out: queued here plus buffered in the channel. */
  get backlog() {
    return this.queuedBytes + (this.channel.readyState === 'open' ? this.channel.bufferedAmount : 0);
  }

  clear() {
    this.queue = [];
    this.queuedBytes = 0;
  }
}

export class Peer extends Emitter {
  #pc;
  #gossip;
  #blobs;
  #chat;
  #state = 'connecting';
  #iceGatheringTimeout;
  #connectTimer;
  #disconnectTimer;

  /**
   * @param {object}  options
   * @param {boolean} options.initiator             true: we create the offer
   * @param {Array}   [options.iceServers]
   * @param {string}  [options.iceTransportPolicy]  'all', or 'relay' to gather only
   *                                                relay candidates (needs a TURN
   *                                                server in iceServers; see turn.js)
   * @param {number}  [options.connectTimeout]      close if not open by then (ms)
   */
  constructor({
    initiator,
    iceServers = DEFAULT_ICE_SERVERS,
    iceTransportPolicy = 'all',
    connectTimeout = DEFAULT_CONNECT_TIMEOUT_MS,
    iceGatheringTimeout = ICE_GATHERING_TIMEOUT_MS,
  } = {}) {
    super();
    this.initiator = Boolean(initiator);
    this.#iceGatheringTimeout = iceGatheringTimeout;
    this.#pc = new RTCPeerConnection({ iceServers, iceTransportPolicy });

    // Negotiated with fixed ids on both sides: no ondatachannel dance, and the
    // channels exist before the offer, so the SDP includes a data section.
    const gossip = this.#pc.createDataChannel('gossip', { negotiated: true, id: 0, ordered: true });
    gossip.bufferedAmountLowThreshold = BUFFER_LOW;
    gossip.onopen = () => {
      if (this.#state !== 'connecting') return;
      clearTimeout(this.#connectTimer);
      this.#state = 'open';
      this.emit('open', this);
      this.#drain(this.#gossip);
      this.#drain(this.#blobs);
      this.#drain(this.#chat);
    };
    gossip.onmessage = (event) => this.emit('message', event.data);
    gossip.onclose = () => this.close();
    gossip.onbufferedamountlow = () => this.#drain(this.#gossip);
    this.#gossip = new Outbox(gossip);

    // A peer running an older version never opens its side of this channel;
    // frames sent to it are lost and requests time out, which the blob
    // exchange handles like any unanswered request.
    const blobs = this.#pc.createDataChannel('blobs', { negotiated: true, id: 1, ordered: true });
    blobs.binaryType = 'arraybuffer';
    blobs.bufferedAmountLowThreshold = BUFFER_LOW;
    blobs.onopen = () => this.#drain(this.#blobs);
    blobs.onmessage = (event) => this.emit('blob-message', event.data);
    blobs.onbufferedamountlow = () => this.#drain(this.#blobs);
    this.#blobs = new Outbox(blobs);

    // Also absent on a peer running an older version: a conversation that
    // finds the channel closed falls back on the public log (§7).
    const chat = this.#pc.createDataChannel('chat', { negotiated: true, id: 2, ordered: true });
    chat.binaryType = 'arraybuffer';
    chat.bufferedAmountLowThreshold = BUFFER_LOW;
    chat.onopen = () => this.#drain(this.#chat);
    chat.onmessage = (event) => this.emit('chat-message', event.data);
    chat.onbufferedamountlow = () => this.#drain(this.#chat);
    this.#chat = new Outbox(chat);

    this.#pc.onconnectionstatechange = () => {
      const state = this.#pc.connectionState;
      clearTimeout(this.#disconnectTimer);
      if (state === 'failed' || state === 'closed') this.close();
      else if (state === 'disconnected') {
        this.#disconnectTimer = setTimeout(() => this.close(), DISCONNECTED_GRACE_MS);
      }
    };
    this.#connectTimer = setTimeout(() => this.#state === 'connecting' && this.close(), connectTimeout);
  }

  get state() {
    return this.#state;
  }

  get isOpen() {
    return this.#state === 'open';
  }

  /** Initiator: create the offer to send to the other side. */
  async createOffer() {
    if (!this.initiator) throw new Error('only the initiator creates an offer');
    await this.#pc.setLocalDescription();
    await iceGatheringComplete(this.#pc, this.#iceGatheringTimeout);
    return this.#localDescription();
  }

  /** Responder: apply the received offer and return the answer to send back. */
  async acceptOffer(offer) {
    if (this.initiator) throw new Error('the initiator cannot accept an offer');
    if (!isSessionDescription(offer, 'offer')) throw new TypeError('invalid offer');
    await this.#pc.setRemoteDescription(offer);
    await this.#pc.setLocalDescription();
    await iceGatheringComplete(this.#pc, this.#iceGatheringTimeout);
    return this.#localDescription();
  }

  /**
   * Initiator: apply the received answer. Returns false (and changes nothing)
   * if an answer was already applied, so a repeated answer can't break the
   * connection.
   */
  async acceptAnswer(answer) {
    if (!this.initiator) throw new Error('only the initiator accepts an answer');
    if (!isSessionDescription(answer, 'answer')) throw new TypeError('invalid answer');
    if (this.#pc.signalingState !== 'have-local-offer') return false;
    await this.#pc.setRemoteDescription(answer);
    return true;
  }

  /** Queue a string for the gossip channel; it is flushed as the channel buffer drains. */
  send(data) {
    if (this.#state === 'closed') return false;
    this.#gossip.push(data);
    this.#drain(this.#gossip);
    return true;
  }

  /** Queue a string or binary frame (ArrayBuffer or typed array) for the blobs channel. */
  sendBlob(data) {
    if (this.#state === 'closed') return false;
    this.#blobs.push(data);
    this.#drain(this.#blobs);
    return true;
  }

  /** Queue a string or binary frame for the chat channel (docs/MESSAGING.md §7). */
  sendChat(data) {
    if (this.#state === 'closed') return false;
    this.#chat.push(data);
    this.#drain(this.#chat);
    return true;
  }

  /** Bytes waiting to go out on the blobs channel. */
  get blobBacklog() {
    return this.#blobs.backlog;
  }

  /** Bytes waiting to go out on the chat channel. */
  get chatBacklog() {
    return this.#chat.backlog;
  }

  close() {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    clearTimeout(this.#connectTimer);
    clearTimeout(this.#disconnectTimer);
    this.#gossip.clear();
    this.#blobs.clear();
    this.#chat.clear();
    try {
      this.#gossip.channel.close();
      this.#blobs.channel.close();
      this.#chat.channel.close();
      this.#pc.close();
    } catch {
      // already closed
    }
    this.emit('close', this);
  }

  #localDescription() {
    const { type, sdp } = this.#pc.localDescription;
    return { type, sdp };
  }

  #drain(outbox) {
    if (this.#state !== 'open') return;
    try {
      outbox.drain();
    } catch {
      if (outbox === this.#gossip) this.close();
      else outbox.clear(); // a failed blobs or chat channel costs that traffic, not the connection
    }
  }
}
