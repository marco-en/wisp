// One WebRTC connection to one peer, carrying a single ordered, reliable data
// channel. Signaling is non-trickle: createOffer/acceptOffer resolve once ICE
// gathering is complete (or times out), so each side sends a single message.
//
// Events: 'open' (peer), 'message' (string), 'close' (peer)
// States: 'connecting' -> 'open' -> 'closed'

import { Emitter } from '../core/emitter.js';

export const DEFAULT_ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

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

export class Peer extends Emitter {
  #pc;
  #channel;
  #queue = [];
  #state = 'connecting';
  #iceGatheringTimeout;
  #connectTimer;
  #disconnectTimer;

  /**
   * @param {object}  options
   * @param {boolean} options.initiator         true: we create the offer
   * @param {Array}   [options.iceServers]
   * @param {number}  [options.connectTimeout]  close if not open by then (ms)
   */
  constructor({
    initiator,
    iceServers = DEFAULT_ICE_SERVERS,
    connectTimeout = DEFAULT_CONNECT_TIMEOUT_MS,
    iceGatheringTimeout = ICE_GATHERING_TIMEOUT_MS,
  } = {}) {
    super();
    this.initiator = Boolean(initiator);
    this.#iceGatheringTimeout = iceGatheringTimeout;
    this.#pc = new RTCPeerConnection({ iceServers });

    // Negotiated with a fixed id on both sides: no ondatachannel dance, and the
    // channel exists before the offer, so the SDP includes a data section.
    const channel = this.#pc.createDataChannel('gossip', { negotiated: true, id: 0, ordered: true });
    channel.bufferedAmountLowThreshold = BUFFER_LOW;
    channel.onopen = () => {
      if (this.#state !== 'connecting') return;
      clearTimeout(this.#connectTimer);
      this.#state = 'open';
      this.emit('open', this);
      this.#drain();
    };
    channel.onmessage = (event) => this.emit('message', event.data);
    channel.onclose = () => this.close();
    channel.onbufferedamountlow = () => this.#drain();
    this.#channel = channel;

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

  /** Queue a string for sending; it is flushed as the channel buffer drains. */
  send(data) {
    if (this.#state === 'closed') return false;
    this.#queue.push(data);
    this.#drain();
    return true;
  }

  close() {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    clearTimeout(this.#connectTimer);
    clearTimeout(this.#disconnectTimer);
    this.#queue = [];
    try {
      this.#channel.close();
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

  #drain() {
    const channel = this.#channel;
    if (this.#state !== 'open' || channel.readyState !== 'open') return;
    try {
      while (this.#queue.length && channel.bufferedAmount < BUFFER_HIGH) channel.send(this.#queue.shift());
    } catch {
      this.close();
    }
  }
}
