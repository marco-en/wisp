// Conversations: the service that turns `dm` and `chat` messages into readable
// history, and writes new ones (docs/MESSAGING.md, stages A and B).
//
// Two envelopes, one conversation. Which one a message is written in is not a
// setting: it is what the other side can read.
//
//   - **`chat`, the ratcheted frame** (stage B), whenever the person has a
//     device with a prekey bundle this device can start a session with. Forward
//     secret and post-compromise secure (§4); the message key is spent on
//     first use, so the plaintext kept here is the only copy there will ever be.
//   - **`dm`, the sealed box** (stage A), when they have none. That is what a
//     client running release 1 looks like — it accepts `chat` and can read
//     nothing of it (§18) — and it is also §4.2's "first contact when the
//     sender holds no prekey bundle for the recipient yet". It has no forward
//     secrecy, and the interface says so (§14).
//
// A conversation that began in stage A keeps its sealed history and continues
// in ratcheted frames: the break §18 describes is in the envelope, not in what
// the person sees. A `Chats` built with no `sessions` is a release-1 client: it
// writes sealed boxes and ignores every frame.
//
// A DM is a message in the sender's own log (chat.js), so this is the one part
// of the app that cannot read what it holds until it tries. Every `dm` that
// reaches this device is opened once, with our X25519 key; the ones that open
// are ours, the rest belong to conversations between other people and are
// never tried again. A `chat` frame is cheaper: its author names the session it
// could belong to, and a lookup tag names the message (sessions.js).
//
//   - **Opening once.** A trial decryption costs a key agreement per entry in
//     the box, so repeating it for every DM in the store on every startup
//     would cost more as the network grows. The plaintext of what opened is
//     kept (`chatMessages`), and how far each log has been scanned is kept
//     with it (`chatScan`), so a restart opens nothing it has opened before
//     and retries nothing that was never ours.
//   - **The plaintext is a second copy of private content**, in the clear in
//     IndexedDB. It adds no exposure in stage A: the ciphertext is right
//     beside it and our key opens it. Stage B, where a message key is
//     discarded after use, is where this copy becomes the only one.
//   - **A DM from a device log** (§3.2) is attributed to the person that
//     device belongs to. One can arrive before the `device` message that links
//     it, which would make `from` disagree with the log's person; those are
//     held aside with their payload and re-checked as links arrive, rather
//     than dropped for good.
//
// A conversation is keyed by the other person (their root id). Its state is
// local and published nowhere: whether it was accepted, what has been read.
//
// Events: 'change' whenever the history, a read mark or a conversation's state
// changed.

import { Emitter } from './emitter.js';
import { linkDevices } from './devices.js';
import { followsOf } from './views.js';
import {
  MAX_PAYLOAD_BYTES,
  blobsOf,
  framePayloadOf,
  isFramePayload,
  messageFrom,
  openPayload,
  payloadOf,
  plaintextOf,
  sealPayload,
  unpad,
} from './chat.js';
import { fromUtf8 } from './encoding.js';
import { isAuthorId } from './feed.js';

const SCAN_KEY = 'chatScan';
const STATE_KEY = 'chatState';
// Payloads held aside for a device link that may never come (see #tryOpen).
const MAX_DEFERRED = 64;
// Frames held aside for the message that would make them readable: the sender
// device's prekey bundle, or the `device` message saying whose device it is.
// Bounded, because anyone can write a frame nobody can open (see #holdFrame).
const MAX_HELD_FRAMES = 64;
// A burst of incoming messages costs one pass over the logs, not one each.
const PASS_DELAY_MS = 50;

/**
 * A failure with something to say to the person. Carries a `code` the
 * interface translates (DESIGN.md §10); the English message is the fallback.
 */
export class ChatError extends Error {
  constructor(message, code, params = {}) {
    super(message);
    this.name = 'ChatError';
    this.code = code;
    this.params = params;
  }
}

/** Sort time: the sender's claim, never later than when this device saw it (DESIGN.md §4). */
const timeOf = (message) => Math.min(message.ts, message.receivedAt);

const oldestFirst = (a, b) => timeOf(a) - timeOf(b) || (a.id < b.id ? -1 : 1);

/**
 * The X25519 key someone published in their profile, or null. Profiles count
 * only in the root log (§3.2), so that is the only log read here.
 */
export function encKeyOf(store, person) {
  let enc = null;
  for (const { msg } of store.entries(person)) if (msg.type === 'profile') enc = msg.body.enc;
  return enc;
}

export class Chats extends Emitter {
  #backend;
  #store;
  #blobs;
  #identity;
  #sessions;
  #messages = new Map(); // message id -> record
  #deferred = new Map(); // message id -> { entry, payload }: opened, but its log's person isn't known yet
  #held = new Map(); // message id -> entry: a frame waiting for the keys that would open it
  #keyNews = false; // a pass saw a `prekeys` or `device` message: the held frames are worth retrying
  #scanned = new Map(); // log -> the seq up to which it has been tried
  #read = new Map(); // partner -> sort time of the newest message read
  #resets = new Map(); // partner -> when a session with them last re-handshaked (§13)
  #accepted = new Set();
  #declined = new Set();
  #queue = Promise.resolve();
  #pending = false; // a pass is already scheduled
  #dirty = new Set(); // message ids not yet written
  #scanning = true;
  #snapshot = null;
  #refs = null; // attachment hash -> { bytes, author, keep }, rebuilt on demand
  #unsubscribe = null;

  /**
   * @param {object}    options
   * @param {object}    options.backend   storage (IdbBackend or MemoryBackend)
   * @param {Store}     options.store
   * @param {BlobStore} options.blobs     attachments, as ciphertext
   * @param {object}    options.identity
   * @param {Sessions=} options.sessions  stage B's ratchet; without it this is
   *   a release-1 client: sealed boxes only, every frame ignored.
   */
  constructor({ backend, store, blobs, identity, sessions = null }) {
    super();
    this.#backend = backend;
    this.#store = store;
    this.#blobs = blobs;
    this.#identity = identity;
    this.#sessions = sessions;
  }

  /** The ratchet, or null on a client that has none. */
  get sessions() {
    return this.#sessions;
  }

  /** Load what was opened before, open what has arrived since, then follow the store. */
  async open() {
    for (const record of await this.#backend.loadChatMessages()) this.#messages.set(record.id, record);
    const scan = (await this.#backend.getMeta(SCAN_KEY)) ?? {};
    for (const [log, seq] of Object.entries(scan)) if (isAuthorId(log) && Number.isInteger(seq)) this.#scanned.set(log, seq);
    const state = (await this.#backend.getMeta(STATE_KEY)) ?? {};
    for (const [partner, at] of Object.entries(state.read ?? {})) if (isAuthorId(partner)) this.#read.set(partner, Number(at) || 0);
    for (const [partner, at] of Object.entries(state.resets ?? {})) if (isAuthorId(partner)) this.#resets.set(partner, Number(at) || 0);
    for (const partner of state.accepted ?? []) if (isAuthorId(partner)) this.#accepted.add(partner);
    for (const partner of state.declined ?? []) if (isAuthorId(partner)) this.#declined.add(partner);
    // A handshake that does not continue the old chain is reported, not hidden:
    // it is what a restore or a reinstall looks like from this side (§13).
    this.#sessions?.on('reset', (remote) => this.#noteReset(remote));

    // Through the queue, not directly: a message can arrive while the first
    // pass runs, and two passes at once would open the same entry twice.
    this.#unsubscribe = this.#store.on('message', () => this.#schedule());
    await this.#schedule();
    this.#scanning = false;
    this.#invalidate();
    return this;
  }

  stop() {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
  }

  /** True until the first pass over the store has finished. */
  get scanning() {
    return this.#scanning;
  }

  // ------------------------------------------------------------ reads

  /**
   * Everything the interface needs, rebuilt when something changed:
   *   { conversations, unreadTotal, requests, scanning }
   * conversations: [{ partner, messages, last, unread, state }], newest first.
   */
  snapshot() {
    if (this.#snapshot) return this.#snapshot;
    const byPartner = new Map();
    for (const message of this.#messages.values()) {
      if (!byPartner.has(message.partner)) byPartner.set(message.partner, []);
      byPartner.get(message.partner).push(message);
    }
    const follows = followsOf(this.#store, this.#identity.id);
    const conversations = [];
    for (const [partner, messages] of byPartner) {
      messages.sort(oldestFirst);
      const readAt = this.#read.get(partner) ?? 0;
      const unread = messages.filter((m) => !m.outgoing && timeOf(m) > readAt).length;
      conversations.push({
        partner,
        messages,
        last: messages[messages.length - 1],
        unread,
        state: this.#stateOf(partner, messages, follows),
        // What the next message will be written in, and whether any of the
        // history is in the envelope that has no forward secrecy (§14).
        encryption: this.#envelopeFor(partner),
        legacy: messages.some((message) => message.kind !== 'ratchet'),
        resetAt: this.#resets.get(partner) ?? null,
      });
    }
    conversations.sort((a, b) => timeOf(b.last) - timeOf(a.last));
    const open = conversations.filter((c) => c.state === 'open');
    this.#snapshot = Object.freeze({
      scanning: this.#scanning,
      conversations,
      open,
      requests: conversations.filter((c) => c.state === 'request'),
      unreadTotal: open.reduce((n, c) => n + c.unread, 0),
    });
    return this.#snapshot;
  }

  /** One conversation, or an empty one for a person never written to. */
  conversation(partner) {
    return (
      this.snapshot().conversations.find((c) => c.partner === partner) ?? {
        partner,
        messages: [],
        last: null,
        unread: 0,
        state: 'open',
        encryption: this.#envelopeFor(partner),
        legacy: false,
        resetAt: this.#resets.get(partner) ?? null,
      }
    );
  }

  /** The people we have a conversation with: the logs to keep asking peers for. */
  partners() {
    return new Set(this.snapshot().conversations.filter((c) => c.state !== 'declined').map((c) => c.partner));
  }

  /**
   * What an attachment blob is, for the image layer (DESIGN.md §7.2, which
   * otherwise only knows the blobs a signed post names): its ciphertext
   * length, a log that holds it, and that it is never evicted.
   */
  blobRef(hash) {
    if (!this.#refs) {
      this.#refs = new Map();
      for (const message of this.#messages.values()) {
        for (const version of blobsOf(message)) {
          // The first message to carry a blob is the log to ask peers for.
          if (!this.#refs.has(version.hash)) this.#refs.set(version.hash, { bytes: version.bytes, author: message.author, keep: true });
        }
      }
    }
    return this.#refs.get(hash) ?? null;
  }

  /**
   * Whether someone can be written to at all: a ratcheted frame needs a prekey
   * bundle from one of their devices, a sealed box the key from their profile.
   * Either is enough, and which one is used is #envelopeFor's answer.
   */
  canWriteTo(partner) {
    return this.#envelopeFor(partner) === 'ratchet' || Boolean(encKeyOf(this.#store, partner));
  }

  /** 'ratchet' if the next message to `partner` can be a frame, else 'sealed'. */
  #envelopeFor(partner) {
    return this.#sessions?.canReach(partner) ? 'ratchet' : 'sealed';
  }

  // ------------------------------------------------------------ writes

  /**
   * Seal a message to `partner` and append it to our log. `images` are the
   * results of chat.js `encryptImage`, each { entry, blobs }.
   * Throws ChatError for anything the person should be told about.
   */
  async send(partner, { text = '', images = [] } = {}) {
    if (!isAuthorId(partner)) throw new ChatError('not a person', 'chat.badPartner');
    const ratchet = this.#envelopeFor(partner) === 'ratchet';
    const recipientEnc = ratchet ? null : encKeyOf(this.#store, partner);
    if (!ratchet && !recipientEnc) throw new ChatError('no published encryption key', 'chat.noKey');
    const fields = { from: this.#identity.id, to: partner, text, images: images.map((image) => image.entry) };
    let payload;
    try {
      payload = ratchet ? framePayloadOf(fields) : payloadOf(fields);
    } catch {
      throw new ChatError('nothing to send', 'chat.empty');
    }
    if (plaintextSize(payload) > MAX_PAYLOAD_BYTES) throw new ChatError('message too long', 'chat.tooLong');

    // Blobs before the message, so a peer that sees it can fetch them at once.
    for (const blob of images.flatMap((image) => image.blobs)) {
      if (!(await this.#blobs.put(blob.hash, blob.bytes))) throw new ChatError('an attachment did not match its hash', 'chat.badAttachment');
    }
    let type = 'dm';
    let body;
    if (ratchet) {
      body = await this.#sessions.seal(partner, plaintextOf(payload));
      // Their last device was removed, or its bundle expired, between the
      // decision above and here. Nothing has been published, so say so.
      if (!body) throw new ChatError('no device to encrypt to', 'chat.noDevice');
      type = 'chat';
    } else {
      body = await sealPayload({ recipientEnc, ownEnc: this.#identity.encryptionPublicKey, payload });
    }
    const entry = await this.#store.publish(this.#identity, type, body);
    if (ratchet) {
      // A frame is addressed to the other devices in the conversation and
      // never to the one that wrote it: there is no session with oneself, and
      // a message key is spent when it is used. So the sender's own copy is
      // kept here and now — this is the only moment it exists in the clear.
      const message = messageFrom({ entry, payload, personOf: () => this.#identity.id, me: this.#identity.id });
      this.#messages.set(entry.id, message);
      this.#dirty.add(entry.id);
    }
    // Publishing emitted 'message', which scheduled a pass; wait for it, so
    // the caller sees the conversation it just wrote to.
    await this.#schedule();
    this.accept(partner);
    return entry;
  }

  /** Mark everything in a conversation as read. */
  markRead(partner) {
    const { messages } = this.conversation(partner);
    if (!messages.length) return;
    const newest = timeOf(messages[messages.length - 1]);
    if ((this.#read.get(partner) ?? 0) >= newest) return;
    this.#read.set(partner, newest);
    this.#saveState();
    this.#invalidate();
  }

  /** Take a conversation out of the requests list. Sending to someone does this too. */
  accept(partner) {
    if (this.#accepted.has(partner) && !this.#declined.has(partner)) return;
    this.#accepted.add(partner);
    this.#declined.delete(partner);
    this.#saveState();
    this.#invalidate();
  }

  /** Hide a conversation. Nothing is sent: the other side learns nothing. */
  decline(partner) {
    if (this.#declined.has(partner)) return;
    this.#declined.add(partner);
    this.#accepted.delete(partner);
    this.#saveState();
    this.#invalidate();
  }

  /**
   * Remove a conversation's messages from this device. The sealed messages
   * stay in the logs they belong to, ours included — an append-only log cannot
   * forget (DESIGN.md §11) — but they are not opened again here, because the
   * scan has passed them.
   */
  async forget(partner) {
    const ids = [...this.#messages.values()].filter((m) => m.partner === partner).map((m) => m.id);
    if (!ids.length) return;
    for (const id of ids) this.#messages.delete(id);
    this.#read.delete(partner);
    this.#resets.delete(partner);
    await this.#backend.deleteChatMessages(ids);
    await this.#saveState();
    this.#invalidate();
  }

  /**
   * The history a backup carries (§9): the plaintext of every message this
   * device has opened, and the local state around it.
   *
   * From stage B on this is the only copy there is — a spent message key cannot
   * read its frame again, by us or by anyone — so the backup is the only thing
   * between a conversation and a lost browser profile. What it must *not* carry
   * is live ratchet state: restoring a snapshot of a ratchet would mean sending
   * under keys the live device has already spent, so sessions are left out and
   * re-handshake, which §13 reports as a session reset.
   */
  exportHistory() {
    return {
      messages: [...this.#messages.values()],
      state: {
        read: Object.fromEntries(this.#read),
        resets: Object.fromEntries(this.#resets),
        accepted: [...this.#accepted],
        declined: [...this.#declined],
      },
    };
  }

  /** Every attachment the history names, by the hash of its ciphertext: what a backup stores. */
  attachmentHashes() {
    const hashes = new Set();
    for (const message of this.#messages.values()) for (const version of blobsOf(message)) hashes.add(version.hash);
    return [...hashes];
  }

  /**
   * Merge a backup's history into this device's: a message this device already
   * holds is left alone, read marks keep the later of the two, and the accepted
   * and declined lists are unioned with declining winning, as the safer half.
   *
   * @returns {Promise<number>} messages added.
   */
  async importHistory(history) {
    const records = (history?.messages ?? []).filter(isChatRecord);
    const added = [];
    for (const record of records) {
      if (this.#messages.has(record.id)) continue;
      this.#messages.set(record.id, record);
      added.push(record);
    }
    if (added.length) await this.#backend.putChatMessages(added);
    const state = history?.state ?? {};
    for (const [partner, at] of Object.entries(state.read ?? {})) {
      if (isAuthorId(partner)) this.#read.set(partner, Math.max(this.#read.get(partner) ?? 0, Number(at) || 0));
    }
    for (const [partner, at] of Object.entries(state.resets ?? {})) {
      if (isAuthorId(partner)) this.#resets.set(partner, Math.max(this.#resets.get(partner) ?? 0, Number(at) || 0));
    }
    for (const partner of state.accepted ?? []) if (isAuthorId(partner) && !this.#declined.has(partner)) this.#accepted.add(partner);
    for (const partner of state.declined ?? []) {
      if (!isAuthorId(partner)) continue;
      this.#declined.add(partner);
      this.#accepted.delete(partner);
    }
    await this.#saveState();
    this.#invalidate();
    return added.length;
  }

  // ------------------------------------------------------------ internals

  #stateOf(partner, messages, follows) {
    if (this.#declined.has(partner)) return 'declined';
    if (partner === this.#identity.id) return 'open';
    if (this.#accepted.has(partner) || follows.has(partner)) return 'open';
    // A conversation we started is one we accepted, whatever the lists say.
    return messages.some((m) => m.outgoing) ? 'open' : 'request';
  }

  /**
   * Queue a pass. A peer's catch-up brings hundreds of messages in a burst,
   * and a pass looks at every log, so the passes are coalesced: one per burst
   * rather than one per message.
   */
  #schedule() {
    if (this.#pending) return this.#queue;
    this.#pending = true;
    this.#queue = this.#queue
      .then(() => new Promise((resolve) => setTimeout(resolve, PASS_DELAY_MS)))
      .then(() => {
        this.#pending = false;
        return this.#run();
      })
      .catch((err) => {
        this.#pending = false;
        console.warn('reading messages failed', err);
      });
    return this.#queue;
  }

  /** Open every `dm` and `chat` not tried yet, then write what came of it. */
  async #run() {
    const links = linkDevices(this.#store);
    const personOf = links.rootOf;
    let changed = false;
    for (const log of this.#store.authors()) {
      const from = this.#scanned.get(log) ?? 0;
      const latest = this.#store.latest(log);
      if (!latest || latest.seq <= from) continue;
      for (const entry of this.#store.entries(log, from)) {
        if (entry.msg.type === 'dm') {
          if (await this.#tryOpen(entry, personOf)) changed = true;
        } else if (entry.msg.type === 'chat' && this.#sessions) {
          if (await this.#tryFrame(entry, personOf)) changed = true;
        } else if (entry.msg.type === 'prekeys' || entry.msg.type === 'device') {
          // What a held frame is waiting for (see #holdFrame).
          this.#keyNews = true;
        }
      }
      this.#scanned.set(log, latest.seq);
      changed = true; // the marker moved, even if nothing opened
    }

    // A bundle or a device link has arrived, so a frame we could not place may
    // be placeable now. Device links are read again: the store can have grown
    // while this pass ran.
    if (this.#keyNews && this.#held.size) {
      this.#keyNews = false;
      const again = [...this.#held.values()];
      this.#held.clear();
      const fresh = linkDevices(this.#store).rootOf;
      for (const entry of again) if (await this.#tryFrame(entry, fresh)) changed = true;
    }

    // A device link may have arrived since: re-check what was held aside. The
    // payload is already open, so this costs nothing but the check.
    for (const [id, held] of this.#deferred) {
      const message = messageFrom({ entry: held.entry, payload: held.payload, personOf, me: this.#identity.id });
      if (!message) continue;
      this.#deferred.delete(id);
      this.#messages.set(id, message);
      this.#dirty.add(id);
      changed = true;
    }
    if (changed) await this.#persist();
  }

  /** True if this entry changed anything. */
  async #tryOpen(entry, personOf) {
    if (this.#messages.has(entry.id) || this.#deferred.has(entry.id)) return false;
    const payload = await openPayload(this.#identity, entry.msg.body);
    if (!payload) return false; // someone else's conversation, or malformed
    const message = messageFrom({ entry, payload, personOf, me: this.#identity.id });
    if (message) {
      this.#messages.set(entry.id, message);
      this.#dirty.add(entry.id);
      return true;
    }
    // Sealed to our key, but `from` is not the person this log is known to
    // belong to. A `device` message linking it may still arrive, so the
    // payload is held rather than dropped — bounded, because a sender could
    // otherwise fill this with claims that will never become true.
    if (this.#deferred.size < MAX_DEFERRED) this.#deferred.set(entry.id, { entry, payload });
    return false;
  }

  /**
   * Try to open one `chat` frame. True if it changed anything.
   *
   * A frame we wrote ourselves is skipped: its plaintext was kept when it was
   * written, because a sender is not among its own recipients (see send()).
   */
  async #tryFrame(entry, personOf) {
    if (this.#messages.has(entry.id) || this.#deferred.has(entry.id)) return false;
    const author = entry.msg.author;
    if (author === this.#identity.author) return false;
    const person = personOf(author);
    let result;
    try {
      result = await this.#sessions.openFrame(entry, { author, person });
    } catch (err) {
      console.warn('opening a frame failed', err);
      return false;
    }
    if (result.status !== 'opened') {
      this.#holdFrame(entry);
      return false;
    }
    let payload;
    try {
      payload = JSON.parse(fromUtf8(unpad(result.plaintext)));
    } catch {
      return false; // it opened and holds something that is not a payload
    }
    if (!isFramePayload(payload)) return false;
    const message = messageFrom({ entry, payload, personOf, me: this.#identity.id });
    if (message) {
      this.#messages.set(entry.id, message);
      this.#dirty.add(entry.id);
      return true;
    }
    // It opened, but `from` is not the person this log is known to belong to.
    // The message key is spent — single use is the point — so what is held
    // aside is the payload, as for a sealed message.
    if (this.#deferred.size < MAX_DEFERRED) this.#deferred.set(entry.id, { entry, payload });
    return false;
  }

  /**
   * Keep a frame that did not open, in case a later message explains it: the
   * sender device's prekey bundle, without which no session can be answered,
   * or the `device` message that says whose device wrote it, without which the
   * session's additional data cannot be built (sessions.js).
   *
   * Only a frame whose author has published a bundle is worth keeping, and only
   * `MAX_HELD_FRAMES` of them, oldest dropped first: anyone can write a frame
   * nobody can open. Held frames live in memory, like the deferred payloads
   * above, so a restart gives up on them — the scan has passed them by then.
   */
  #holdFrame(entry) {
    if (this.#held.has(entry.id)) return;
    if (!this.#store.entries(entry.msg.author).some(({ msg }) => msg.type === 'prekeys')) return;
    if (this.#held.size >= MAX_HELD_FRAMES) this.#held.delete(this.#held.keys().next().value);
    this.#held.set(entry.id, entry);
  }

  /** A session with one of someone's devices re-handshaked: show it, with the date (§13). */
  #noteReset(remote) {
    const person = linkDevices(this.#store).rootOf(remote);
    this.#resets.set(person, Date.now());
    this.#saveState();
    this.#invalidate();
  }

  async #persist() {
    const records = [...this.#dirty].map((id) => this.#messages.get(id)).filter(Boolean);
    this.#dirty.clear();
    if (records.length) await this.#backend.putChatMessages(records);
    await this.#backend.setMeta(SCAN_KEY, Object.fromEntries(this.#scanned));
    this.#invalidate();
  }

  #saveState() {
    return this.#backend
      .setMeta(STATE_KEY, {
        read: Object.fromEntries(this.#read),
        resets: Object.fromEntries(this.#resets),
        accepted: [...this.#accepted],
        declined: [...this.#declined],
      })
      .catch((err) => console.warn('saving conversation state failed', err));
  }

  #invalidate() {
    this.#snapshot = null;
    this.#refs = null;
    this.emit('change');
  }
}

/**
 * A message record as this service writes one. Checked when it comes back from
 * a backup, which is a file the person chose and a password they typed, but not
 * therefore a file this code wrote.
 */
function isChatRecord(record) {
  return (
    record !== null &&
    typeof record === 'object' &&
    isAuthorId(record.partner) &&
    isAuthorId(record.author) &&
    typeof record.id === 'string' &&
    typeof record.outgoing === 'boolean' &&
    Number.isSafeInteger(record.ts) &&
    Number.isSafeInteger(record.receivedAt) &&
    (record.text === null || typeof record.text === 'string') &&
    Array.isArray(record.images) &&
    (record.kind === 'sealed' || record.kind === 'ratchet')
  );
}

/** Bytes a payload takes once padded: what decides whether it can be sealed. */
const plaintextSize = (payload) => {
  try {
    return plaintextOf(payload).length;
  } catch {
    return Infinity; // too long for the largest bucket
  }
};
