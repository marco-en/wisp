// Real test images, drawn on a canvas and encoded the way the composer will
// (WebP, JPEG where the browser can't encode WebP). Browser only.

import { b64url } from '../../src/core/encoding.js';
import { hashB64url } from '../../src/core/crypto.js';

async function encode(width, height, draw, quality) {
  const canvas = new OffscreenCanvas(width, height);
  draw(canvas.getContext('2d'), width, height);
  let blob = await canvas.convertToBlob({ type: 'image/webp', quality });
  if (blob.type !== 'image/webp') blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return { bytes, type: blob.type, width, height, hash: await hashB64url(bytes) };
}

/** A labelled picture: a gradient in `hue`, a grid, and big text. */
function painter(label, hue) {
  return (ctx, w, h) => {
    const gradient = ctx.createLinearGradient(0, 0, w, h);
    gradient.addColorStop(0, `hsl(${hue} 70% 55%)`);
    gradient.addColorStop(1, `hsl(${(hue + 60) % 360} 70% 35%)`);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.lineWidth = Math.max(1, w / 640);
    for (let x = 0; x < w; x += w / 16) ctx.strokeRect(x, 0, w / 16, h);
    for (let y = 0; y < h; y += h / 12) ctx.strokeRect(0, y, w, h / 12);
    ctx.fillStyle = '#fff';
    ctx.font = `700 ${Math.round(h / 6)}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, w / 2, h / 2);
    ctx.font = `${Math.round(h / 40)}px monospace`;
    ctx.fillText(`${w} × ${h}`, w / 2, h / 2 + h / 6);
  };
}

/**
 * An image entry for a post plus the blobs behind it:
 * { image, blobs: [{ hash, bytes }] }. `zoom` adds a version twice the size.
 */
export async function makePostImage({ label, hue = 220, width = 1280, height = 960, zoom = false, alt } = {}) {
  const draw = painter(label, hue);
  const display = await encode(width, height, draw, 0.8);
  const thumb = await encode(32, Math.max(1, Math.round((32 * height) / width)), draw, 0.5);
  const image = { hash: display.hash, type: display.type, width, height, bytes: display.bytes.length, thumb: b64url(thumb.bytes) };
  const blobs = [{ hash: display.hash, bytes: display.bytes }];
  if (zoom) {
    const big = await encode(width * 2, height * 2, draw, 0.8);
    image.zoom = { hash: big.hash, type: big.type, width: big.width, height: big.height, bytes: big.bytes.length };
    blobs.push({ hash: big.hash, bytes: big.bytes });
  }
  if (alt) image.alt = alt;
  return { image, blobs };
}
