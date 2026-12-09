// Byte/string helpers and canonical JSON. Runs in browsers and Node >= 20.

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export const utf8 = (str) => encoder.encode(str);
export const fromUtf8 = (bytes) => decoder.decode(bytes);

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

export function isB64url(value, length) {
  return typeof value === 'string' && B64URL_RE.test(value) && (length === undefined || value.length === length);
}

export function b64url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(str) {
  if (!isB64url(str) || str.length % 4 === 1) throw new Error('invalid base64url');
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/**
 * Run `bytes` through a compression stream, refusing to collect more than
 * `maxBytes` of output. The cap is what makes decompressing something a
 * stranger sent safe: a few hundred bytes of deflate can expand without
 * bound, and the limit is checked per chunk rather than at the end, so a
 * hostile payload is abandoned instead of buffered.
 *
 * Used by invite codes (src/net/manual-signaling.js) and by the seeds that
 * links carry (src/core/seed.js).
 */
export async function pipeBytes(bytes, transform, maxBytes = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(transform).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new RangeError('too large');
    }
    chunks.push(value);
  }
  return concatBytes(...chunks);
}

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));

const ALPHANUMERIC = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Random [0-9a-zA-Z] string, uniformly distributed (rejection sampling). */
export function randomId(length = 20) {
  let out = '';
  while (out.length < length) {
    for (const b of randomBytes(length * 2)) {
      if (b < 248 && out.length < length) out += ALPHANUMERIC[b % 62];
    }
  }
  return out;
}

/**
 * Canonical JSON: object keys sorted by UTF-16 code units, no whitespace,
 * properties whose value is undefined omitted. Signatures and message ids are
 * computed over this form, so every peer must produce identical bytes.
 * Only plain JSON values are accepted.
 */
export function canonicalize(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('cannot canonicalize a non-finite number');
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('cannot canonicalize a non-plain object');
      }
      const keys = Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort();
      return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
    }
    default:
      throw new TypeError(`cannot canonicalize a ${typeof value}`);
  }
}
