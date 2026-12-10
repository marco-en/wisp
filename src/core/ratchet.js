// The ratchet behind a stage B conversation (docs/MESSAGING.md §4): X3DH over
// the prekey bundles two devices published in their logs, then a Double Ratchet
// with header encryption and lookup tags.
//
// Everything here is a pure function over **serializable session state**: plain
// JSON values, keys as base64url, no CryptoKey held open. That is deliberate.
// Ratchet state is written to IndexedDB after every message (§9), and a state
// that cannot be stored and reloaded would mean a conversation that does not
// survive closing the tab.
//
// ---------------------------------------------------------------- the handshake
//
// Alice starts a session with Bob's device *d* from the `prekeys` bundle in
// *d*'s log (feed.js `isPrekeysBody`):
//
//   DH1 = X25519(IK_A, SPK_d)      DH2 = X25519(EK_A, IK_d)
//   DH3 = X25519(EK_A, SPK_d)
//   SK ‖ NHK_b = HKDF(DH1 ‖ DH2 ‖ DH3, salt = 0^32, info = ".../chat/x3dh")
//   HK_a       = HKDF(DH1,            salt = 0^32, info = ".../chat/initial-header")
//
// `EK_A` is a fresh ephemeral, carried in the header of every frame Alice sends
// before Bob answers. There are no one-time prekeys: the log gives replay
// protection for free (§4.2).
//
// **Why the first chain's header key comes from DH1 alone.** Headers are
// encrypted, and Bob has to read Alice's first header to find `EK_A` — which he
// needs before he can compute SK. So the one value the first header may be
// encrypted under is the one Bob can derive without it: DH1, which he computes
// as X25519(SPK_d, IK_A), reading IK_A from the bundle in Alice's device log.
// Every later chain's header key comes out of the root chain, as Signal's
// header-encryption variant has it.
//
// ---------------------------------------------------------------- the ratchet
//
// Root step (a DH ratchet):
//   RK', CK, NHK = HKDF(ikm = X25519(DHs, DHr), salt = RK, info = ".../chat/root")
// Chain step (the symmetric ratchet):
//   CK'          = HMAC(CK, 0x02)
//   MK ‖ nonce ‖ tag = HKDF(HMAC(CK, 0x01), 0^32, ".../chat/msg", 52 bytes)
//
// So one step yields a single-use 32-byte message key, the 12-byte nonce it is
// used with — derived, never carried, and so impossible to reuse — and the
// 8-byte **lookup tag** that goes in the frame. A receiver matches tags against
// keys it has derived in advance, instead of trying to decrypt.
//
// ---------------------------------------------------------------- the header
//
// `h` is AES-256-GCM over a fixed binary header, under the chain's header key,
// with the session's AD and a nonce derived from the message number:
//
//   dh  32 bytes   the sender's current ratchet public key
//   pn   3 bytes   how long the sender's previous chain was
//   n    3 bytes   this message's number in the current chain
//   e   32 bytes   optional: the X3DH ephemeral, until the session is two-way
//
// 38 or 70 bytes, so the ciphertext is 54 or 86 bytes — exactly the range
// `isChatBody` has accepted since release 1 (§5). That range is why the layout
// is binary and the nonce derived: a JSON header would not fit, and a client
// running release 1 rejects anything outside it, which would stall the log.
//
// A message number is therefore capped at 2^24, far above the 2000-key skipped
// cap that bounds how far a chain can run ahead of a receiver.

import { b64url, concatBytes, fromB64url, isB64url, utf8 } from './encoding.js';
import { PUBLIC_KEY_LENGTH, agree, gcmDecrypt, gcmEncrypt, generateX25519, hkdf, hmacSha256, sha256 } from './crypto.js';

const NS = 'p2p-social/v1/chat/';
const CONVO_NS = 'p2p-social/v1/convo/dm/';
const ZERO32 = new Uint8Array(32);

export const STATE_VERSION = 1;

/** Header sizes, and so the two lengths `isChatBody` accepts for `h` (§5). */
export const HEADER_BYTES = 38;
export const HEADER_WITH_EK_BYTES = 70;

/** Parameters of §17, each one a bound on work a stranger can ask of us. */
export const PRECOMPUTED_TAGS = 256;
export const SKIPPED_MAX = 2000;
export const SKIPPED_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Header numbers tried on a chain we have not seen yet: shallow pass, then deep. */
export const NEW_CHAIN_SCAN = 8;
export const NEW_CHAIN_SCAN_DEEP = 256;
/** Header numbers tried when answering a first contact (§11: bounded, for strangers). */
export const INITIAL_SCAN = 16;

const MAX_COUNTER = 2 ** 24 - 1;

// ---------------------------------------------------------------- ids and AD

/**
 * The conversation id of a pair of people (§6.1): both sides compute the same
 * one with no negotiation, and it reveals the pair only to someone who already
 * guessed it.
 */
export async function convoIdOf(a, b) {
  const [low, high] = a < b ? [a, b] : [b, a];
  return b64url(await sha256(utf8(`${CONVO_NS}${low}/${high}`)));
}

/**
 * The additional data every AES-GCM operation in a session is bound to (§4.3):
 *
 *   rootA ‖ deviceA ‖ IK_A ‖ rootB ‖ d ‖ IK_d ‖ convoId
 *
 * A (`rootA`, `deviceA`, `ikA`) is always the side that started the session, so
 * both ends build the same bytes. Including both root ids is what makes a
 * session about *people*: a frame cannot be replayed into another conversation,
 * another pair of devices, or another pair of identities.
 */
export function sessionAD({ rootA, deviceA, ikA, rootB, deviceB, ikB, convo }) {
  const parts = [rootA, deviceA, ikA, rootB, deviceB, ikB, convo];
  if (!parts.every((part) => isB64url(part, PUBLIC_KEY_LENGTH))) throw new TypeError('malformed session AD');
  return concatBytes(...parts.map(fromB64url));
}

// ---------------------------------------------------------------- key schedule

async function rootStep(rk, dhOut) {
  const okm = await hkdf(dhOut, fromB64url(rk), utf8(`${NS}root`), 96);
  return { rk: b64url(okm.subarray(0, 32)), ck: b64url(okm.subarray(32, 64)), nhk: b64url(okm.subarray(64, 96)) };
}

/** One step of a symmetric chain: the next chain key, and this message's key, nonce and tag. */
async function chainStep(ck) {
  const raw = fromB64url(ck);
  const seed = await hmacSha256(raw, new Uint8Array([1]));
  const next = await hmacSha256(raw, new Uint8Array([2]));
  const okm = await hkdf(seed, ZERO32, utf8(`${NS}msg`), 52);
  return {
    ck: b64url(next),
    mk: b64url(okm.subarray(0, 32)),
    nonce: b64url(okm.subarray(32, 44)),
    tag: b64url(okm.subarray(44, 52)),
  };
}

async function x3dhSecrets(dh1, dh2, dh3) {
  const okm = await hkdf(concatBytes(dh1, dh2, dh3), ZERO32, utf8(`${NS}x3dh`), 64);
  return { sk: b64url(okm.subarray(0, 32)), nhkb: b64url(okm.subarray(32, 64)) };
}

/**
 * The header key of an initiator's first chain, from DH1 alone: the initiator
 * computes it as X25519(IK_A, SPK_d), the responder as X25519(SPK_d, IK_A).
 */
export const initialHeaderKey = async (dh1) => b64url(await hkdf(dh1, ZERO32, utf8(`${NS}initial-header`), 32));

// ---------------------------------------------------------------- the header

const headerNonce = (n) => {
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setUint32(8, n);
  return nonce;
};

const writeU24 = (bytes, at, value) => {
  bytes[at] = (value >>> 16) & 0xff;
  bytes[at + 1] = (value >>> 8) & 0xff;
  bytes[at + 2] = value & 0xff;
};

const readU24 = (bytes, at) => (bytes[at] << 16) | (bytes[at + 1] << 8) | bytes[at + 2];

function encodeHeader({ dh, pn, n, e }) {
  if (!(pn >= 0 && pn <= MAX_COUNTER) || !(n >= 0 && n <= MAX_COUNTER)) throw new RangeError('chain too long');
  const out = new Uint8Array(e ? HEADER_WITH_EK_BYTES : HEADER_BYTES);
  out.set(fromB64url(dh), 0);
  writeU24(out, 32, pn);
  writeU24(out, 35, n);
  if (e) out.set(fromB64url(e), HEADER_BYTES);
  return out;
}

function decodeHeader(bytes) {
  if (bytes.length !== HEADER_BYTES && bytes.length !== HEADER_WITH_EK_BYTES) return null;
  return {
    dh: b64url(bytes.subarray(0, 32)),
    pn: readU24(bytes, 32),
    n: readU24(bytes, 35),
    e: bytes.length === HEADER_WITH_EK_BYTES ? b64url(bytes.subarray(HEADER_BYTES)) : null,
  };
}

/** The header of `h` under one header key at one message number, or null. */
export async function openHeader(headerKey, h, ad, n) {
  let header;
  try {
    header = decodeHeader(await gcmDecrypt(fromB64url(headerKey), headerNonce(n), fromB64url(h), ad));
  } catch {
    return null; // not this key, not this number, or not a header at all
  }
  // `n` is in the plaintext as well as in the nonce; they have to agree.
  return header && header.n === n ? header : null;
}

/** openHeader over a range of message numbers: { header, n }, or null. */
export async function scanHeader(headerKey, h, ad, from, count) {
  for (let n = from; n < from + count; n++) {
    const header = await openHeader(headerKey, h, ad, n);
    if (header) return { header, n };
  }
  return null;
}

// ---------------------------------------------------------------- sessions

const session = (fields) => ({
  v: STATE_VERSION,
  rk: null,
  dhs: null,
  dhr: null,
  cks: null,
  ckr: null,
  ns: 0,
  nr: 0,
  pn: 0,
  hks: null,
  nhks: null,
  hkr: null,
  nhkr: null,
  ek: null,
  skipped: [],
  ...fields,
});

/**
 * Start a session with a device whose bundle we hold: the initiator's half of
 * X3DH, plus the first DH ratchet step, so the session can send at once.
 *
 * `ourIk` is this device's long-term messaging key as { d, x }; `theirIk` and
 * `theirSpk` come from the `prekeys` message in their device's log. The
 * responder's signed prekey doubles as the first ratchet key it is sent to,
 * exactly as in X3DH.
 */
export async function initiate({ convo, remote, ad, ourIk, theirIk, theirSpk, now = Date.now() }) {
  const ek = await generateX25519();
  const dh1 = await agree(ourIk, theirSpk);
  const { sk, nhkb } = await x3dhSecrets(dh1, await agree(ek, theirIk), await agree(ek, theirSpk));
  const hka = await initialHeaderKey(dh1);
  const dhs = await generateX25519();
  const { rk, ck, nhk } = await rootStep(sk, await agree(dhs, theirSpk));
  return session({
    id: sessionId(remote, 'a'),
    convo,
    remote,
    role: 'a',
    ad: b64url(ad),
    ik: theirIk,
    rk,
    dhs,
    dhr: theirSpk,
    cks: ck,
    hks: hka,
    nhks: nhk,
    nhkr: nhkb,
    ek, // in every header we send until they answer
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * The responder's half of X3DH, from the ephemeral in the initiator's first
 * header. The session cannot send yet: its first DH ratchet step happens when
 * that first frame is read, which is what gives it a sending chain.
 *
 * `ourSpk` is the signed prekey the initiator used — which may not be the
 * current one, so a device keeps its recent prekeys (see sessions.js).
 */
export async function accept({ convo, remote, ad, ourIk, ourSpk, theirIk, e, now = Date.now() }) {
  const dh1 = await agree(ourSpk, theirIk);
  const { sk, nhkb } = await x3dhSecrets(dh1, await agree(ourIk, e), await agree(ourSpk, e));
  return session({
    id: sessionId(remote, 'b'),
    convo,
    remote,
    role: 'b',
    ad: b64url(ad),
    ik: theirIk,
    // The ephemeral this session was built from. Kept because it is what tells
    // a new handshake from the same frame offered twice: without it, an initial
    // frame could be re-derived from the prekey for as long as we hold it, and
    // "read once" would be false for the first message of every session.
    peerEk: e,
    rk: sk,
    dhs: ourSpk, // the key they ratcheted to
    nhks: nhkb,
    nhkr: await initialHeaderKey(dh1),
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * A session's id: the other device's log and which side started it. Both roles
 * can exist for one pair of devices, because two sides can start a session at
 * the same moment and neither can be told to forget what it has already sent;
 * `prefer` below settles which one of the two is sent on.
 */
export const sessionId = (remote, role) => `${remote}:${role}`;

/**
 * Of the sessions we hold with one device, the one to send on: the one started
 * by whichever device has the smaller id. Both sides apply the same rule to the
 * same pair, so both end up on one session and the DH ratchet keeps turning —
 * where picking "mine" on each side would leave two half-sessions that never
 * take a ratchet step and so never gain post-compromise security.
 */
export function prefer(sessions, ourDevice) {
  const ready = sessions.filter((s) => s.cks);
  if (ready.length < 2) return ready[0] ?? null;
  const initiator = (s) => (s.role === 'a' ? ourDevice : s.remote);
  return ready.reduce((best, s) => (initiator(s) < initiator(best) ? s : best));
}

// ---------------------------------------------------------------- sending

/**
 * Take the next message key of the sending chain: the key, its nonce, its
 * lookup tag, and the encrypted header to put beside them.
 * @returns {Promise<{ state, mk, nonce, tag, h, n }>}
 */
export async function send(state, { now = Date.now() } = {}) {
  if (!state.cks) throw new Error('this session has nothing to send with yet');
  const { ck, mk, nonce, tag } = await chainStep(state.cks);
  const header = encodeHeader({ dh: state.dhs.x, pn: state.pn, n: state.ns, e: state.ek?.x ?? null });
  const h = await gcmEncrypt(fromB64url(state.hks), headerNonce(state.ns), header, fromB64url(state.ad));
  return {
    state: { ...state, cks: ck, ns: state.ns + 1, updatedAt: now },
    mk,
    nonce,
    tag,
    h: b64url(h),
    n: state.ns,
  };
}

// ---------------------------------------------------------------- receiving

/** A fresh tag window over the current receiving chain: derived, nothing committed. */
export const freshWindow = (state) => ({ from: state.nr, ck: state.ckr, entries: [] });

/** Derive `count` more message keys into a window, without advancing the session. */
export async function extendWindow(window, count) {
  for (let i = 0; i < count && window.ck; i++) {
    const stepped = await chainStep(window.ck);
    window.entries.push({
      n: window.from + window.entries.length,
      mk: stepped.mk,
      nonce: stepped.nonce,
      tag: stepped.tag,
      ck: stepped.ck,
    });
    window.ck = stepped.ck;
  }
  return window;
}

function pruneSkipped(state, now) {
  let skipped = state.skipped.filter((s) => now - s.at < SKIPPED_MAX_AGE_MS);
  // The cap bounds how much a peer can make us keep; the age is what makes
  // "an undelivered frame stops being deliverable" true rather than hoped for.
  if (skipped.length > SKIPPED_MAX) skipped = skipped.slice(skipped.length - SKIPPED_MAX);
  return skipped.length === state.skipped.length ? state : { ...state, skipped };
}

const asSkipped = (hk, entry, now) => ({ hk, n: entry.n, mk: entry.mk, nonce: entry.nonce, tag: entry.tag, at: now });

/**
 * Commit a window up to `n`: the message keys before it are kept aside for
 * frames that have not arrived (§4.4), and the chain moves past it.
 */
export function consumeWindow(state, window, n, { now = Date.now() } = {}) {
  const index = n - window.from;
  const entry = window.entries[index];
  if (!entry) return null;
  const skipped = [...state.skipped];
  for (let i = 0; i < index; i++) skipped.push(asSkipped(state.hkr, window.entries[i], now));
  return {
    state: pruneSkipped({ ...state, ckr: entry.ck, nr: n + 1, skipped, updatedAt: now }, now),
    mk: entry.mk,
    nonce: entry.nonce,
    tag: entry.tag,
    n,
  };
}

/** Keep the rest of the receiving chain aside, up to `upTo`: a chain is ending. */
async function skipTo(state, upTo, now) {
  if (!state.ckr || upTo <= state.nr) return state;
  const window = await extendWindow(freshWindow(state), Math.min(upTo - state.nr, SKIPPED_MAX));
  const skipped = [...state.skipped, ...window.entries.map((entry) => asSkipped(state.hkr, entry, now))];
  return pruneSkipped({ ...state, ckr: window.ck, nr: state.nr + window.entries.length, skipped }, now);
}

/**
 * A DH ratchet step: the sender has spoken with a new ratchet key, so the chain
 * we were receiving on ends and two new chains begin. Every round trip through
 * here is what gives the session post-compromise security (§4.4).
 */
export async function step(state, header, { now = Date.now() } = {}) {
  const ending = await skipTo(state, header.pn, now);
  const first = await rootStep(ending.rk, await agree(ending.dhs, header.dh));
  const dhs = await generateX25519();
  const second = await rootStep(first.rk, await agree(dhs, header.dh));
  return {
    ...ending,
    pn: ending.ns,
    ns: 0,
    nr: 0,
    hks: ending.nhks, // read before they are replaced: this chain's keys were promised last time
    hkr: ending.nhkr,
    nhkr: first.nhk,
    nhks: second.nhk,
    dhr: header.dh,
    dhs,
    ckr: first.ck,
    cks: second.ck,
    rk: second.rk,
    // They have answered, so the handshake is over: the ephemeral stops
    // travelling, and the next frame we send is an ordinary ratcheted one.
    ek: null,
    updatedAt: now,
  };
}

/**
 * Read one key entry of a `chat` body with this session.
 *
 * Dispatch is by lookup tag, never by trial decryption: a tag is matched
 * against the keys kept aside and against the window of keys derived ahead on
 * the current chain. Only a chain we have never seen — the sender took a DH
 * ratchet step — needs the header to be tried at all, and that try is bounded.
 *
 * `window` is the caller's tag window for this session (sessions.js keeps one
 * per session and throws it away whenever the chain moves). `deep` widens both
 * bounds, and the caller only sets it once nothing else in the frame matched.
 *
 * @returns {Promise<{ state, mk, nonce, n, stepped: boolean } | null>}
 */
export async function receiveEntry(state, entry, { window = null, deep = false, now = Date.now() } = {}) {
  const ad = fromB64url(state.ad);

  // A key kept aside for a frame that arrived out of order, or a month late.
  const late = state.skipped.findIndex((s) => s.tag === entry.t);
  if (late !== -1) {
    const used = state.skipped[late];
    const skipped = state.skipped.filter((_, i) => i !== late);
    return { state: { ...state, skipped, updatedAt: now }, mk: used.mk, nonce: used.nonce, n: used.n, stepped: false };
  }

  // The chain we are receiving on: the tag says which message this is.
  if (state.ckr && window) {
    const limit = deep ? SKIPPED_MAX : PRECOMPUTED_TAGS;
    for (;;) {
      const found = window.entries.find((e) => e.tag === entry.t);
      if (found) {
        // The header is read for what it confirms rather than what it carries:
        // a frame claiming another chain's ratchet key is not this message.
        const header = await openHeader(state.hkr, entry.h, ad, found.n);
        if (!header || header.dh !== state.dhr) return null;
        const taken = consumeWindow(state, window, found.n, { now });
        return taken && { ...taken, stepped: false };
      }
      if (!window.ck || window.entries.length >= limit) break;
      await extendWindow(window, Math.min(Math.max(4, window.entries.length), PRECOMPUTED_TAGS));
    }
  }

  // A chain we have not seen: they answered, or sent again after answering.
  if (state.nhkr) {
    const found = await scanHeader(state.nhkr, entry.h, ad, 0, deep ? NEW_CHAIN_SCAN_DEEP : NEW_CHAIN_SCAN);
    if (found) {
      const stepped = await step(state, found.header, { now });
      const taken = consumeWindow(stepped, await extendWindow(freshWindow(stepped), found.n + 1), found.n, { now });
      if (taken) return { ...taken, stepped: true };
    }
  }
  return null;
}

/**
 * Answer a first contact: a frame from a device we hold no session with, whose
 * header may be encrypted under HK_a = HKDF(X25519(our prekey, their IK)).
 *
 * The scan is deliberately short (§11): this runs for a frame from anyone whose
 * log we replicate, so what a stranger can ask of us is one X25519 agreement —
 * which the caller caches per (their IK, our prekey) — and a handful of AES-GCM
 * attempts, not a key schedule per message.
 *
 * `knownEphemerals` are the ephemerals of sessions we already hold with this
 * device. An initial frame naming one of them has been answered before, and
 * answering it again would re-derive a message key that was spent — so it is
 * refused, while a handshake with a fresh ephemeral is answered as a new
 * session, which is what a restore on their side looks like (§13).
 *
 * @returns {Promise<{ state, mk, nonce, n } | null>}
 */
export async function receiveInitial({
  convo,
  remote,
  ad,
  ourIk,
  ourSpk,
  theirIk,
  headerKey,
  entry,
  knownEphemerals = [],
  now = Date.now(),
}) {
  const found = await scanHeader(headerKey, entry.h, ad, 0, INITIAL_SCAN);
  if (!found?.header.e) return null; // readable, but not the start of a session
  if (knownEphemerals.includes(found.header.e)) return null;
  const fresh = await accept({ convo, remote, ad, ourIk, ourSpk, theirIk, e: found.header.e, now });
  const stepped = await step(fresh, found.header, { now });
  const taken = consumeWindow(stepped, await extendWindow(freshWindow(stepped), found.n + 1), found.n, { now });
  return taken && { ...taken, stepped: true };
}
