// Gossip replication over open connections (see DESIGN.md §7).
//
// A connection ("conn") is anything with:
//   initiator: boolean, send(string), close(), on('message', fn), on('close', fn)
// and optionally `source` / `topic` labels. Peer (WebRTC) is one; tests use fakes.
//
// Frames are JSON:
//   hello { t, v, author, all, have, blobs?, session?, trackers? }
//                                      first frame on every connection.
//                                      have: { author: latestSeq } for the logs
//                                      the sender holds or wants (0 = wants, has
//                                      none); all: also send logs not in `have`;
//                                      blobs: true if the sender serves images on
//                                      the connection's blobs channel (§7.2);
//                                      session: random id of the sender's swarm
//                                      (one per page load), for duplicate
//                                      connections (below); trackers: tracker
//                                      URLs that worked for the sender lately
//                                      (DESIGN.md §5.1), added through the
//                                      `helloExtras` option.
//   want  { t, have }                  send what follows these seqs (gap repair)
//   msgs  { t, msgs }                  signed messages, at most ~64 KB per frame
//
// Events: 'peers' (connection set or identities changed),
//         'conn' (conn) for every connection added, before its hello,
//         'hello' (remote, frame) for every hello accepted (frame untrusted),
//         'rejected' ({ remote, status, author, reason }) for invalid or forked data.
//
// `author` in a hello is the log the sender writes: on a linked device (§3.2)
// that is the device key, so a person's devices replicate with each other like
// any two peers.
//
// For per-author rooms (DESIGN.md §6) the swarm also tracks, per connection,
// which logs the remote holds (`holders`) and how useful it has been
// (`evictOne`), and announces the logs we want but don't hold (`setWanted`).

import { Emitter } from '../core/emitter.js';
import { isAuthorId } from '../core/feed.js';
import { randomId } from '../core/encoding.js';

export const PROTOCOL_VERSION = 1;

const MAX_FRAME_CHARS = 512 * 1024;
const MAX_BATCH_CHARS = 64 * 1024;
const MAX_MSGS_PER_FRAME = 1000;
const MAX_CLOCK_ENTRIES = 100_000;
const HELLO_TIMEOUT_MS = 15_000;
const WANT_THROTTLE_MS = 5_000;
const SESSION_RE = /^[A-Za-z0-9]{8,32}$/;

/** Parse an untrusted clock into a Map(author -> seq), dropping bad entries. */
function parseClock(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const clock = new Map();
  for (const [author, seq] of Object.entries(value)) {
    if (clock.size >= MAX_CLOCK_ENTRIES) break;
    if (isAuthorId(author) && Number.isSafeInteger(seq) && seq >= 0) clock.set(author, seq);
  }
  return clock;
}

export class Swarm extends Emitter {
  #store;
  #identity;
  #helloTimeout;
  #blobs;
  #helloExtras;
  #records = new Map(); // conn -> per-connection state
  #wanted = new Set(); // authors we want even if we hold nothing of them yet
  #session = randomId(); // this page load, as peers see it in our hello
  #unsubscribe;

  /**
   * @param {Store}   store
   * @param {object}  identity
   * @param {object}  [options]
   * @param {number}  [options.helloTimeout]  close a connection whose hello hasn't come by then (ms)
   * @param {boolean} [options.blobs]         announce that we serve images (a BlobExchange is attached)
   * @param {Function} [options.helloExtras]  () => object: more fields for our hello (never overriding the swarm's own)
   */
  constructor(store, identity, { helloTimeout = HELLO_TIMEOUT_MS, blobs = false, helloExtras = () => ({}) } = {}) {
    super();
    this.#store = store;
    this.#identity = identity;
    this.#helloTimeout = helloTimeout;
    this.#blobs = blobs;
    this.#helloExtras = helloExtras;
    this.#unsubscribe = store.on('message', (entry, { local }) => {
      if (local) this.#forward([entry.msg], null);
    });
  }

  get size() {
    return this.#records.size;
  }

  /** Snapshot of the current connections, for display. */
  peers() {
    return [...this.#records.values()].map((r) => ({
      remote: r.remote,
      initiator: r.conn.initiator,
      source: r.conn.source,
      topic: r.conn.topic,
      since: r.since,
      received: r.received,
    }));
  }

  /**
   * Number of identified connections that can serve `author`'s log: the author
   * themselves, or a peer that holds it. For our own id, peers that want our
   * log count too (they are our followers).
   */
  holders(author) {
    let count = 0;
    for (const r of this.#records.values()) {
      if (r.remote && !r.closed && this.#serves(r, author)) count++;
    }
    return count;
  }

  /**
   * Identified connections that serve images, best sources for `author`'s
   * first: those serving their log, then the most useful.
   */
  blobPeers(author) {
    const records = [...this.#records.values()].filter((r) => r.remote && !r.closed && r.blobs && typeof r.conn.sendBlob === 'function');
    const score = (r) => (author && this.#serves(r, author) ? 1 : 0);
    records.sort((a, b) => score(b) - score(a) || b.received - a.received);
    return records.map((r) => r.conn);
  }

  /**
   * Declare the logs we want besides those we hold (followed and viewed
   * authors). They go into every hello with seq 0; newly wanted ones are
   * requested from the peers already connected.
   */
  setWanted(authors) {
    const next = new Set([...authors].filter((a) => isAuthorId(a) && a !== this.#identity.author));
    const added = [...next].filter((a) => !this.#wanted.has(a));
    this.#wanted = next;
    if (!added.length) return;
    const have = Object.fromEntries(added.map((a) => [a, this.#store.latest(a)?.seq ?? 0]));
    for (const record of this.#records.values()) {
      if (record.remote) this.#send(record, { t: 'want', have });
    }
  }

  /**
   * Close the least useful identified connection to make room for a new one.
   * Never closes the last connection serving one of `protectedAuthors`, nor a
   * connection for which `keep(conn)` is true. Returns whether one was closed.
   */
  evictOne({ protectedAuthors = [], keep = () => false } = {}) {
    const records = [...this.#records.values()].filter((r) => r.remote && !r.closed);
    const sole = new Set();
    for (const author of protectedAuthors) {
      const serving = records.filter((r) => this.#serves(r, author));
      if (serving.length === 1) sole.add(serving[0]);
    }
    const candidates = records.filter((r) => !sole.has(r) && !keep(r.conn));
    if (!candidates.length) return false;
    // Fewest messages contributed, then longest since the last one, then newest.
    candidates.sort((a, b) => a.received - b.received || a.lastReceived - b.lastReceived || b.since - a.since);
    candidates[0].conn.close();
    return true;
  }

  /** Start replicating over an open connection. */
  add(conn) {
    if (this.#records.has(conn)) return;
    const record = {
      conn,
      remote: null, // author id, once hello arrives
      session: null, // the remote's session id, if its hello had one
      all: false, // remote wants every log we hold
      blobs: false, // remote serves images
      interest: new Set(), // authors the remote holds or wants
      holds: new Set(), // authors the remote holds at least one message of
      wants: new Map(), // author -> { have, at }: our recent want requests
      received: 0, // new messages this connection gave us
      lastReceived: 0,
      queue: Promise.resolve(),
      since: Date.now(),
      closed: false,
      helloTimer: null,
    };
    this.#records.set(conn, record);
    conn.on('message', (data) => this.#onFrame(record, data));
    conn.on('close', () => this.#remove(record));
    record.helloTimer = setTimeout(() => record.remote || conn.close(), this.#helloTimeout);
    this.emit('conn', conn);
    this.#send(record, {
      ...this.#helloExtras(),
      t: 'hello',
      v: PROTOCOL_VERSION,
      author: this.#identity.author,
      all: true, // open replication for now; social-distance sets come later
      have: this.#hello(),
      ...(this.#blobs && typeof conn.sendBlob === 'function' ? { blobs: true } : {}),
      session: this.#session,
    });
    this.emit('peers');
  }

  #hello() {
    const have = this.#store.clock();
    for (const author of this.#wanted) have[author] ??= 0;
    return have;
  }

  #serves(record, author) {
    if (record.remote === author) return true;
    // Our own room (our person's): peers that want our log are our followers.
    return author === this.#identity.id ? record.interest.has(author) : record.holds.has(author);
  }

  #learn(record, clock) {
    for (const [author, seq] of clock) {
      record.interest.add(author);
      if (seq > 0) record.holds.add(author);
    }
  }

  /** Close every connection and stop listening to the store. */
  close() {
    this.#unsubscribe();
    for (const record of [...this.#records.values()]) record.conn.close();
  }

  // ------------------------------------------------------------ frames

  #onFrame(record, data) {
    if (record.closed || typeof data !== 'string' || data.length > MAX_FRAME_CHARS) return;
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      return;
    }
    if (frame === null || typeof frame !== 'object') return;
    if (!record.remote && frame.t !== 'hello') return; // hello must come first
    // Handle frames one at a time per connection, in arrival order.
    record.queue = record.queue
      .then(() => this.#handle(record, frame))
      .catch((err) => console.warn('gossip frame failed', err));
  }

  async #handle(record, frame) {
    if (record.closed) return;
    switch (frame.t) {
      case 'hello':
        return this.#onHello(record, frame);
      case 'want':
        return this.#sendMissing(record, frame.have, false);
      case 'msgs':
        return this.#onMsgs(record, frame.msgs);
    }
  }

  #onHello(record, frame) {
    if (record.remote) return;
    const me = this.#identity.author;
    const remote = frame.author;
    const have = parseClock(frame.have);
    if (frame.v !== PROTOCOL_VERSION || !isAuthorId(remote) || remote === me || !have) {
      record.conn.close();
      return;
    }

    // Two connections to the same identity. From two page loads of it (a
    // reload, a backup restored on a new device, a browser back from a
    // crash), the older one is almost certainly dead, kept only until WebRTC
    // notices (~15 s): keep the newcomer. Only this side holds both, so only
    // this side decides.
    //
    // From the same page load (both sides dialed at once), or from a peer too
    // old to send a session: keep the one initiated by the smaller id. Both
    // sides hold both connections and apply the same rule, so they close the
    // same one.
    const session = typeof frame.session === 'string' && SESSION_RE.test(frame.session) ? frame.session : null;
    const existing = [...this.#records.values()].find((r) => r !== record && r.remote === remote && !r.closed);
    if (existing && session && existing.session && session !== existing.session) {
      existing.conn.close();
    } else if (existing) {
      const winner = me < remote ? me : remote;
      const initiatorOf = (r) => (r.conn.initiator ? me : remote);
      if (initiatorOf(record) !== winner || initiatorOf(existing) === winner) {
        record.conn.close();
        return;
      }
      existing.conn.close();
    }

    clearTimeout(record.helloTimer);
    record.remote = remote;
    record.session = session;
    record.all = frame.all === true;
    record.blobs = frame.blobs === true;
    this.#learn(record, have);
    this.emit('peers');
    this.emit('hello', remote, frame);
    this.#sendMissingFor(record, have, record.all);
  }

  async #onMsgs(record, msgs) {
    if (!Array.isArray(msgs) || msgs.length === 0 || msgs.length > MAX_MSGS_PER_FRAME) return;
    const results = await this.#store.ingestMany(msgs);
    const added = [];
    const want = {};
    const now = Date.now();
    for (const result of results) {
      switch (result.status) {
        case 'added':
          record.interest.add(result.author);
          record.holds.add(result.author);
          record.received++;
          record.lastReceived = now;
          added.push(result.entry.msg);
          break;
        case 'duplicate':
          record.interest.add(result.author);
          record.holds.add(result.author);
          break;
        case 'gap': {
          record.interest.add(result.author);
          record.holds.add(result.author);
          const last = record.wants.get(result.author);
          if (!last || last.have !== result.have || now - last.at > WANT_THROTTLE_MS) {
            want[result.author] = result.have;
            record.wants.set(result.author, { have: result.have, at: now });
          }
          break;
        }
        case 'invalid':
        case 'conflict':
          this.emit('rejected', { remote: record.remote, status: result.status, author: result.author, reason: result.reason });
          break;
      }
    }
    if (Object.keys(want).length) this.#send(record, { t: 'want', have: want });
    if (added.length) this.#forward(added, record);
  }

  // ------------------------------------------------------------ sending

  #sendMissing(record, value, includeUnlisted) {
    const clock = parseClock(value);
    if (!clock) return;
    this.#learn(record, clock);
    this.#sendMissingFor(record, clock, includeUnlisted);
  }

  #sendMissingFor(record, clock, includeUnlisted) {
    const authors = includeUnlisted ? new Set([...this.#store.authors(), ...clock.keys()]) : clock.keys();
    const msgs = [];
    for (const author of authors) {
      for (const entry of this.#store.entries(author, clock.get(author) ?? 0)) msgs.push(entry.msg);
    }
    this.#sendMsgs(record, msgs);
  }

  /** Send new messages to every identified connection except `except`. */
  #forward(msgs, except) {
    for (const record of this.#records.values()) {
      if (record === except || !record.remote || record.closed) continue;
      this.#sendMsgs(record, record.all ? msgs : msgs.filter((m) => record.interest.has(m.author)));
    }
  }

  #sendMsgs(record, msgs) {
    let batch = [];
    let size = 0;
    const flush = () => {
      if (batch.length) this.#send(record, { t: 'msgs', msgs: batch });
      batch = [];
      size = 0;
    };
    for (const msg of msgs) {
      const length = JSON.stringify(msg).length;
      if (batch.length && (size + length > MAX_BATCH_CHARS || batch.length >= MAX_MSGS_PER_FRAME)) flush();
      batch.push(msg);
      size += length;
    }
    flush();
  }

  #send(record, frame) {
    if (record.closed) return;
    try {
      record.conn.send(JSON.stringify(frame));
    } catch {
      record.conn.close();
    }
  }

  #remove(record) {
    if (record.closed) return;
    record.closed = true;
    clearTimeout(record.helloTimer);
    this.#records.delete(record.conn);
    this.emit('peers');
  }
}
