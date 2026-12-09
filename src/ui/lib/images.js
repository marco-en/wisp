// Preparing a picked file for a post: checks, encoding (in a worker), hashes.
//
//   const prepared = await prepareImage(file)
//   → { display, zoom, thumb, isGif }   display/zoom: { hash, bytes, type, width, height }
//   imageEntry(prepared, alt) → the entry for a post's `images`
//
// Errors are ImageError, with a message meant for the person.

import { b64url } from '../../core/encoding.js';
import { hashB64url } from '../../core/crypto.js';
import { IMAGE_RULES, ImageError, sourceProblem } from './image-sizes.js';

export { ImageError };

let worker = null;
let nextId = 0;
const pending = new Map(); // id -> { resolve, reject }

function encodeInWorker(file) {
  if (!worker) {
    worker = new Worker(new URL('./image-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data: { id, result, error } }) => {
      const call = pending.get(id);
      pending.delete(id);
      if (error) call?.reject(new ImageError(error.message, error.code, error.params));
      else call?.resolve(result);
    };
    worker.onerror = () => {
      // The worker can't run here: fail what's waiting, and encode on the page from now on.
      for (const call of pending.values()) call.reject(new ImageError('retry-on-page', 'image.retryOnPage'));
      pending.clear();
      worker = false;
    };
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, file });
  });
}

async function encode(file) {
  if (worker !== false && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
    try {
      return await encodeInWorker(file);
    } catch (err) {
      if (err.code !== 'image.retryOnPage') throw err;
    }
  }
  const { encodeImage } = await import('./image-encode.js');
  return encodeImage(file);
}

/** The image's size from its header, without decoding all of it. */
function dimensions(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new ImageError("This browser can't open this image format.", 'image.unreadable'));
    };
    img.src = url;
  });
}

/** Check, encode and hash a picked file. */
export async function prepareImage(file) {
  if (!file.type.startsWith('image/')) throw new ImageError('Only images can be attached.', 'image.notAnImage');
  // Checked before decoding too: a 500 MB file should be refused without the
  // browser being asked to open it.
  const tooLarge = sourceProblem({ size: file.size, width: 1, height: 1 });
  if (tooLarge) throw tooLarge;
  const { width, height } = await dimensions(file);
  const problem = sourceProblem({ size: file.size, width, height });
  if (problem) throw problem;

  const { display, zoom, thumb } = await encode(file);
  const withHash = async (version) => ({ ...version, hash: await hashB64url(version.bytes) });
  return {
    display: await withHash(display),
    zoom: zoom ? await withHash(zoom) : null,
    thumb: b64url(thumb),
    isGif: file.type === 'image/gif',
  };
}

const versionEntry = ({ hash, type, width, height, bytes }) => ({ hash, type, width, height, bytes: bytes.length });

/** The entry for a post's `images` list. */
export function imageEntry(prepared, alt = '') {
  const entry = { ...versionEntry(prepared.display), thumb: prepared.thumb };
  if (prepared.zoom) entry.zoom = versionEntry(prepared.zoom);
  if (alt.trim()) entry.alt = alt.trim();
  return entry;
}

/** Bytes a prepared image adds to this device (both versions). */
export const preparedBytes = (prepared) => prepared.display.bytes.length + (prepared.zoom?.bytes.length ?? 0);
