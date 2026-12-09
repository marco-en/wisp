// Web Worker: encodes picked images off the page's thread, so a 12 MP photo
// doesn't freeze the composer. Messages: { id, file } in, { id, result } or
// { id, error: { message, code, params } } out.
//
// A reason travels as its parts rather than as an Error, which structured
// clone would strip of everything but its message: the page rebuilds the
// ImageError from them, so the interface can still translate it.

import { encodeImage, ImageError } from './image-encode.js';

self.onmessage = async ({ data: { id, file } }) => {
  try {
    const result = await encodeImage(file);
    const transfer = [result.display.bytes.buffer, result.thumb.buffer];
    if (result.zoom) transfer.push(result.zoom.bytes.buffer);
    self.postMessage({ id, result }, transfer);
  } catch (err) {
    const error =
      err instanceof ImageError
        ? { message: err.message, code: err.code, params: err.params }
        : { message: 'Could not process this image.', code: 'image.failed' };
    self.postMessage({ id, error });
  }
};
