// Size rules for images posted from this device (DESIGN.md §4.2). Pure
// functions: no DOM, so Node tests can check them.
//
//   display version  long side 1280 px, aim 200 KB, never over 350 KB
//   zoom version     long side 2560 px, aim 700 KB, never over 1 MB; only
//                    when the source's long side exceeds 1600 px
//   very tall/wide   (ratio over 3:1) the short side is capped instead
//                    (960 / 1920 px), or comics and long screenshots would
//                    become unreadable strips
//   placeholder      32 px on the long side, at most 1000 base64url chars

import { LIMITS } from '../../core/feed.js';

/**
 * A reason an image can't be posted. `code` says which reason, so the
 * interface can translate it (src/ui/i18n/errors.js); `message` is the English
 * wording, which is what shows if a language has no entry for the code.
 */
export class ImageError extends Error {
  constructor(message, code = null, params = {}) {
    super(message);
    this.code = code;
    this.params = params;
  }
}

export const IMAGE_RULES = Object.freeze({
  maxFileBytes: 40 * 1024 * 1024,
  maxPixels: 50_000_000, // decoding takes width × height × 4 bytes of memory
  tallRatio: 3,
  display: Object.freeze({ long: 1280, tallShort: 960, target: 200 * 1024, cap: LIMITS.imageBytes }),
  zoom: Object.freeze({ long: 2560, tallShort: 1920, target: 700 * 1024, cap: LIMITS.zoomBytes, minSourceLong: 1600 }),
  thumb: Object.freeze({ long: 32, maxChars: LIMITS.thumbLength }),
  // [scale, quality] tried in turn until a version fits its target.
  attempts: Object.freeze([
    [1, 0.82],
    [1, 0.72],
    [1, 0.62],
    [0.8, 0.72],
    [0.8, 0.62],
  ]),
});

/** The size of `width` × `height` scaled down (never up) to a version's limits. */
export function fitSize(width, height, { long, tallShort = long }) {
  const longSide = Math.max(width, height);
  const shortSide = Math.min(width, height);
  const tall = longSide / shortSide > IMAGE_RULES.tallRatio;
  const scale = Math.min(1, tall ? tallShort / shortSide : long / longSide, LIMITS.imageSide / longSide);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Which versions to make from a source: { display: {width, height}, zoom: {width, height} | null }. */
export function planImage(width, height) {
  const display = fitSize(width, height, IMAGE_RULES.display);
  let zoom = null;
  if (Math.max(width, height) > IMAGE_RULES.zoom.minSourceLong) {
    zoom = fitSize(width, height, IMAGE_RULES.zoom);
    if (zoom.width <= display.width && zoom.height <= display.height) zoom = null; // nothing to gain
  }
  return { display, zoom };
}

/**
 * Why a source can't be used ({ size, width, height }), as an ImageError the
 * interface can translate; null if it is fine.
 */
export function sourceProblem({ size, width, height }) {
  const mb = IMAGE_RULES.maxFileBytes / (1024 * 1024);
  const megapixels = IMAGE_RULES.maxPixels / 1_000_000;
  if (size > IMAGE_RULES.maxFileBytes) {
    return new ImageError(`This file is over ${mb} MB.`, 'image.tooManyBytes', { max: mb });
  }
  if (width * height > IMAGE_RULES.maxPixels) {
    return new ImageError(`This image is over ${megapixels} megapixels.`, 'image.tooManyPixels', { max: megapixels });
  }
  if (!(width >= 1 && height >= 1)) return new ImageError('This image is empty.', 'image.emptyImage');
  return null;
}
