// Message format: one signed, append-only log per author (see docs/DESIGN.md §4).
//
//   { author, seq, prev, ts, type, body, sig }
//
// sig = Ed25519 over canonicalize({ author, seq, prev, ts, type, body })
// id  = base64url(SHA-256(canonicalize(full signed message)))

import { canonicalize, utf8, isB64url } from './encoding.js';
import { sign, verify, hashB64url, PUBLIC_KEY_LENGTH, SIGNATURE_LENGTH, HASH_LENGTH, MAX_RECIPIENTS } from './crypto.js';

export const MAX_MESSAGE_BYTES = 16 * 1024;
export const MAX_SEQ = 2 ** 31 - 1;

export const LIMITS = Object.freeze({
  nameLength: 64,
  bioLength: 500,
  postLength: 4000,
  sealedCiphertextLength: 12000, // base64url chars
  // Images (docs/DESIGN.md §4.1): the bytes travel as blobs; a post holds references.
  images: 4,
  imageBytes: 350 * 1024, // display version
  zoomBytes: 1024 * 1024, // zoom version
  imageSide: 8192, // px, either side
  thumbLength: 1000, // base64url chars
  altLength: 420,
});

export const IMAGE_TYPES = Object.freeze(['image/webp', 'image/jpeg']);

const MESSAGE_FIELDS = ['author', 'body', 'prev', 'seq', 'sig', 'ts', 'type'];

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** obj is a plain object whose keys are all of `required` plus any of `optional`. */
function hasExactKeys(obj, required, optional = []) {
  if (!isPlainObject(obj)) return false;
  return required.every((k) => hasOwn(obj, k)) && Object.keys(obj).every((k) => required.includes(k) || optional.includes(k));
}

const isText = (v, max) => typeof v === 'string' && v.length <= max && v.trim().length > 0;

export const isAuthorId = (v) => isB64url(v, PUBLIC_KEY_LENGTH);
export const isMessageId = (v) => isB64url(v, HASH_LENGTH);

// A reference to another message (DESIGN.md §4.3): its id, plus the log it
// lives in. A message id resolves to nothing on its own — rooms and gossip are
// keyed by author — so the author is what makes the other end findable.
const isRef = (r) => hasExactKeys(r, ['id', 'author']) && isMessageId(r.id) && isAuthorId(r.author);

// What a reply points at: the message it answers and the first post of the
// thread (the same ref for a direct reply to a top-level post). Neither can be
// checked against anything: this device may never hold either message.
const isReplyRefs = (r) => hasExactKeys(r, ['parent', 'root']) && isRef(r.parent) && isRef(r.root);

// AES-GCM nonce: 12 bytes -> 16 chars. Wrapped content key: 32 + 16 tag bytes -> 64 chars.
const isSealedBox = (b) =>
  hasExactKeys(b, ['iv', 'ct', 'keys']) &&
  isB64url(b.iv, 16) &&
  isB64url(b.ct) &&
  b.ct.length >= 22 &&
  b.ct.length <= LIMITS.sealedCiphertextLength &&
  Array.isArray(b.keys) &&
  b.keys.length >= 1 &&
  b.keys.length <= MAX_RECIPIENTS &&
  b.keys.every((k) => hasExactKeys(k, ['epk', 'iv', 'wk']) && isB64url(k.epk, PUBLIC_KEY_LENGTH) && isB64url(k.iv, 16) && isB64url(k.wk, 64));

const isSide = (v) => Number.isInteger(v) && v >= 1 && v <= LIMITS.imageSide;
const VARIANT_FIELDS = ['hash', 'type', 'width', 'height', 'bytes'];

/** Fields of one stored version of an image: the blob's hash and what it must contain. */
const hasVariantFields = (v, maxBytes) =>
  isB64url(v.hash, HASH_LENGTH) &&
  IMAGE_TYPES.includes(v.type) &&
  isSide(v.width) &&
  isSide(v.height) &&
  Number.isInteger(v.bytes) &&
  v.bytes >= 1 &&
  v.bytes <= maxBytes;

const isZoomVariant = (v) => hasExactKeys(v, VARIANT_FIELDS) && hasVariantFields(v, LIMITS.zoomBytes);

/** An image in a post: the display version, a placeholder, an optional zoom version and alt text. */
const isImage = (img) =>
  hasExactKeys(img, [...VARIANT_FIELDS, 'thumb'], ['zoom', 'alt']) &&
  hasVariantFields(img, LIMITS.imageBytes) &&
  isB64url(img.thumb) &&
  img.thumb.length >= 16 &&
  img.thumb.length <= LIMITS.thumbLength &&
  (img.zoom === undefined || (isZoomVariant(img.zoom) && img.zoom.hash !== img.hash)) &&
  (img.alt === undefined || isText(img.alt, LIMITS.altLength));

const isImageList = (list) =>
  Array.isArray(list) &&
  list.length >= 1 &&
  list.length <= LIMITS.images &&
  list.every(isImage) &&
  new Set(list.map((img) => img.hash)).size === list.length;

// text and images are each optional, but a post has at least one of them.
// sensitive is only ever `true` (absent otherwise), so a post has one signed form.
// `reply` makes the post a reply and `quote` a quote rewisp (DESIGN.md §4.3);
// both may be present. A post with a quote and nothing of its own is therefore
// impossible: that is what a `rewisp` is for.
const isPostBody = (b) =>
  hasExactKeys(b, [], ['text', 'images', 'sensitive', 'reply', 'quote']) &&
  (b.text !== undefined || b.images !== undefined) &&
  (b.text === undefined || isText(b.text, LIMITS.postLength)) &&
  (b.images === undefined || isImageList(b.images)) &&
  (b.sensitive === undefined || (b.sensitive === true && b.images !== undefined)) &&
  (b.reply === undefined || isReplyRefs(b.reply)) &&
  (b.quote === undefined || isRef(b.quote));

// A device log linked to this (root) log, or one it no longer counts beyond
// `upTo` (DESIGN.md §3.2). Linking carries `proof`, the device key's signature
// over deviceClaim(root): a log can't claim a device that didn't agree.
const isDeviceBody = (b) =>
  isAuthorId(b?.key) &&
  isText(b.name, LIMITS.nameLength) &&
  (b.active === true
    ? hasExactKeys(b, ['key', 'name', 'active', 'proof']) && isB64url(b.proof, SIGNATURE_LENGTH)
    : b.active === false && hasExactKeys(b, ['key', 'name', 'active', 'upTo']) && Number.isInteger(b.upTo) && b.upTo >= 0 && b.upTo <= MAX_SEQ);

const BODY_VALIDATORS = {
  profile: (b) =>
    hasExactKeys(b, ['name', 'enc'], ['bio']) &&
    isText(b.name, LIMITS.nameLength) &&
    (b.bio === undefined || (typeof b.bio === 'string' && b.bio.length <= LIMITS.bioLength)) &&
    isAuthorId(b.enc), // an X25519 public key has the same encoding as an author id
  post: isPostBody,
  follow: (b) => hasExactKeys(b, ['target', 'following']) && isAuthorId(b.target) && typeof b.following === 'boolean',
  like: (b) => hasExactKeys(b, ['target', 'value']) && isMessageId(b.target) && typeof b.value === 'boolean',
  // Passing a post on unchanged (DESIGN.md §4.3). Unlike a like, which is only
  // ever shown on a post the client already holds, a rewisp has to be able to
  // fetch its target, so it carries a ref and not a bare message id.
  rewisp: (b) => hasExactKeys(b, ['target', 'value']) && isRef(b.target) && typeof b.value === 'boolean',
  dm: isSealedBox,
  device: isDeviceBody,
};

export const MESSAGE_TYPES = Object.freeze(Object.keys(BODY_VALIDATORS));

export function isValidBody(type, body) {
  return hasOwn(BODY_VALIDATORS, type) && BODY_VALIDATORS[type](body);
}

/** Structural checks only (no signature). Returns a reason string, or null if OK. */
function structuralError(msg) {
  if (!hasExactKeys(msg, MESSAGE_FIELDS)) return 'unexpected or missing fields';
  if (!isAuthorId(msg.author)) return 'bad author';
  if (!Number.isInteger(msg.seq) || msg.seq < 1 || msg.seq > MAX_SEQ) return 'bad seq';
  if (msg.seq === 1 ? msg.prev !== null : !isMessageId(msg.prev)) return 'bad prev';
  if (!Number.isSafeInteger(msg.ts) || msg.ts < 0) return 'bad ts';
  if (!isB64url(msg.sig, SIGNATURE_LENGTH)) return 'bad sig encoding';
  if (!isValidBody(msg.type, msg.body)) return `bad ${String(msg.type).slice(0, 20)} body`;
  if (msg.type === 'device' && msg.body.key === msg.author) return 'a log is not its own device';
  return null;
}

/** What a device key signs to agree to be a device of `root`: the `proof` of a device message. */
export const deviceClaim = (root) => utf8(canonicalize({ t: 'wisp/device', root }));

/** The proof a device gives to be linked to `root` (DESIGN.md §3.2). */
export const signDeviceClaim = (devicePrivateKey, root) => sign(devicePrivateKey, deviceClaim(root));

/** True if `proof` is `key`'s signature agreeing to be a device of `root`. */
export const isDeviceProof = (key, proof, root) => verify(key, proof, deviceClaim(root));

const unsignedPart = ({ author, seq, prev, ts, type, body }) => ({ author, seq, prev, ts, type, body });

export const messageId = (msg) => hashB64url(utf8(canonicalize(msg)));

/**
 * Create and sign the next message of `identity`'s log: the one this device
 * writes, identity.author (DESIGN.md §3.2).
 * `latest` is { seq, id } of the author's last message, or null for the first.
 */
export async function createMessage(identity, latest, type, body, { ts = Date.now() } = {}) {
  if (!isValidBody(type, body)) throw new TypeError(`invalid ${type} body`);
  const unsigned = {
    author: identity.author,
    seq: latest ? latest.seq + 1 : 1,
    prev: latest ? latest.id : null,
    ts,
    type,
    body,
  };
  const msg = { ...unsigned, sig: await sign(identity.signingKey, utf8(canonicalize(unsigned))) };
  const encoded = utf8(canonicalize(msg));
  if (encoded.length > MAX_MESSAGE_BYTES) throw new RangeError('message too large');
  return { id: await hashB64url(encoded), msg };
}

/**
 * Fully validate a message received from anyone: structure, size, signature.
 * Does not check its place in the log; the store does that.
 * Returns { ok: true, id } or { ok: false, reason }.
 */
export async function verifyMessage(msg) {
  const error = structuralError(msg);
  if (error) return { ok: false, reason: error };
  let encoded;
  try {
    encoded = utf8(canonicalize(msg));
  } catch {
    return { ok: false, reason: 'not canonicalizable' };
  }
  if (encoded.length > MAX_MESSAGE_BYTES) return { ok: false, reason: 'too large' };
  if (!(await verify(msg.author, msg.sig, utf8(canonicalize(unsignedPart(msg)))))) {
    return { ok: false, reason: 'bad signature' };
  }
  if (msg.type === 'device' && msg.body.active && !(await isDeviceProof(msg.body.key, msg.body.proof, msg.author))) {
    return { ok: false, reason: 'bad device proof' };
  }
  return { ok: true, id: await hashB64url(encoded) };
}
