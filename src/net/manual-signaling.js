// Invite codes for fully serverless connections: a session description is
// compressed into a short text code that people copy/paste (or turn into a QR code).
//
//   p2ps1.<base64url(deflate-raw(JSON { t: type, s: sdp }))>

import { b64url, fromB64url, utf8, fromUtf8, concatBytes } from '../core/encoding.js';
import { isSessionDescription } from './peer.js';

const PREFIX = 'p2ps1.';
const MAX_CODE_LENGTH = 32 * 1024;
const MAX_DECODED_BYTES = 64 * 1024;

async function pipeBytes(bytes, transform, maxBytes = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error('invite code too large');
    }
    chunks.push(value);
  }
  return concatBytes(...chunks);
}

/** Encode a session description ({ type, sdp }) as an invite code. */
export async function encodeSignal(description) {
  if (!isSessionDescription(description, description?.type)) throw new TypeError('invalid session description');
  const json = JSON.stringify({ t: description.type, s: description.sdp });
  return PREFIX + b64url(await pipeBytes(utf8(json), new CompressionStream('deflate-raw')));
}

/**
 * Decode an invite code into a session description of the expected type
 * ('offer' or 'answer'). Throws a readable error if the code is not usable.
 */
export async function decodeSignal(code, expectedType) {
  // Codes pasted from chats often pick up line breaks or spaces.
  const compact = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
  if (!compact.startsWith(PREFIX) || compact.length > MAX_CODE_LENGTH) throw new Error('not an invite code');
  let parsed;
  try {
    const bytes = fromB64url(compact.slice(PREFIX.length));
    parsed = JSON.parse(fromUtf8(await pipeBytes(bytes, new DecompressionStream('deflate-raw'), MAX_DECODED_BYTES)));
  } catch (err) {
    if (err.message === 'invite code too large') throw err;
    throw new Error('damaged invite code');
  }
  const description = { type: parsed?.t, sdp: parsed?.s };
  if (!isSessionDescription(description, description.type)) throw new Error('damaged invite code');
  if (description.type !== expectedType) {
    throw new Error(expectedType === 'offer' ? 'this is a reply code, not an invite' : 'this is an invite, not a reply code');
  }
  return description;
}
