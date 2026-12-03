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

/** A reason an image can't be posted, worded for the person. */
export class ImageError extends Error {}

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

/** Why a source can't be used ({ size, width, height }), as a sentence for the person; null if fine. */
export function sourceProblem({ size, width, height }) {
  if (size > IMAGE_RULES.maxFileBytes) return 'This file is over 40 MB.';
  if (width * height > IMAGE_RULES.maxPixels) return 'This image is over 50 megapixels.';
  if (!(width >= 1 && height >= 1)) return 'This image is empty.';
  return null;
}
