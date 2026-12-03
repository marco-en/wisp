// Web Worker: encodes picked images off the page's thread, so a 12 MP photo
// doesn't freeze the composer. Messages: { id, file } in, { id, result } or
// { id, error } out.

import { encodeImage, ImageError } from './image-encode.js';

self.onmessage = async ({ data: { id, file } }) => {
  try {
    const result = await encodeImage(file);
    const transfer = [result.display.bytes.buffer, result.thumb.buffer];
    if (result.zoom) transfer.push(result.zoom.bytes.buffer);
    self.postMessage({ id, result }, transfer);
  } catch (err) {
    self.postMessage({ id, error: err instanceof ImageError ? err.message : 'Could not process this image.' });
  }
};
