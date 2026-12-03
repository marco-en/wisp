import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdentity } from '../src/core/identity.js';
import { createMessage, verifyMessage, isValidBody, LIMITS } from '../src/core/feed.js';
import { ImageIndex, imagesOf, variantsOf } from '../src/core/images.js';
import { BlobStore } from '../src/core/blobs.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { Store } from '../src/core/store.js';
import { fakeImage } from './helpers.js';

const alice = await createIdentity();
const bob = await createIdentity();
const H = (c) => c.repeat(43); // a well-formed hash
const image = (fields = {}) => ({ hash: H('a'), type: 'image/webp', width: 1280, height: 960, bytes: 200_000, thumb: 'T'.repeat(40), ...fields });
const zoom = (fields = {}) => ({ hash: H('z'), type: 'image/webp', width: 2560, height: 1920, bytes: 700_000, ...fields });
const without = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

// ------------------------------------------------------------ post validation

test('post bodies: text, images, or both', () => {
  assert.ok(isValidBody('post', { text: 'hi' }));
  assert.ok(isValidBody('post', { images: [image()] }));
  assert.ok(isValidBody('post', { text: 'hi', images: [image()] }));
  assert.ok(isValidBody('post', { images: [image({ zoom: zoom(), alt: 'A cat on a sofa' })] }));
  assert.ok(isValidBody('post', { images: [image()], sensitive: true }));
  const four = ['a', 'b', 'c', 'd'].map((c) => image({ hash: H(c) }));
  assert.ok(isValidBody('post', { text: 'four', images: four }));
});

test('post bodies: invalid shapes are refused', () => {
  const cases = {
    empty: {},
    'blank text only': { text: '  ' },
    'no images': { images: [] },
    'five images': { images: ['a', 'b', 'c', 'd', 'e'].map((c) => image({ hash: H(c) })) },
    'duplicate images': { images: [image(), image()] },
    'images not an array': { images: image() },
    'unknown field': { text: 'x', extra: 1 },
    'sensitive false': { images: [image()], sensitive: false },
    'sensitive without images': { text: 'x', sensitive: true },
    'missing thumb': { images: [without(image(), 'thumb')] },
    'missing bytes': { images: [without(image(), 'bytes')] },
    'unknown image field': { images: [image({ focus: [0.5, 0.5] })] },
    'png type': { images: [image({ type: 'image/png' })] },
    'bad hash': { images: [image({ hash: 'short' })] },
    'zero width': { images: [image({ width: 0 })] },
    'too wide': { images: [image({ width: LIMITS.imageSide + 1 })] },
    'fractional height': { images: [image({ height: 10.5 })] },
    'display over cap': { images: [image({ bytes: LIMITS.imageBytes + 1 })] },
    'thumb too long': { images: [image({ thumb: 'T'.repeat(LIMITS.thumbLength + 1) })] },
    'thumb not base64url': { images: [image({ thumb: 'T'.repeat(30) + '+' })] },
    'empty alt': { images: [image({ alt: ' ' })] },
    'alt too long': { images: [image({ alt: 'x'.repeat(LIMITS.altLength + 1) })] },
    'zoom over cap': { images: [image({ zoom: zoom({ bytes: LIMITS.zoomBytes + 1 }) })] },
    'zoom with thumb': { images: [image({ zoom: { ...zoom(), thumb: 'T'.repeat(40) } })] },
    'zoom same hash': { images: [image({ zoom: zoom({ hash: H('a') }) })] },
  };
  for (const [name, body] of Object.entries(cases)) {
    assert.equal(isValidBody('post', body), false, name);
  }
});

test('a signed post with 4 images, zoom versions and alt text fits in one message', async () => {
  const images = ['a', 'b', 'c', 'd'].map((c) =>
    image({ hash: H(c), thumb: 'T'.repeat(LIMITS.thumbLength), alt: 'x'.repeat(LIMITS.altLength), zoom: zoom({ hash: H(c.toUpperCase()) }) }),
  );
  const { msg } = await createMessage(alice, null, 'post', { text: 'y'.repeat(4000), images, sensitive: true });
  assert.deepEqual((await verifyMessage(msg)).ok, true);
});

// ------------------------------------------------------------ index

test('ImageIndex maps every referenced version to its posts', async () => {
  const store = new Store(new MemoryBackend());
  await store.open();
  const z = zoom();
  await store.publish(alice, 'post', { text: 'plain' });
  await store.publish(alice, 'post', { images: [image({ zoom: z })], sensitive: true });
  const index = new ImageIndex(store);
  assert.equal(index.get(H('a')).role, 'display');
  assert.equal(index.get(H('z')).role, 'zoom');
  assert.equal(index.get(H('z')).bytes, z.bytes);
  assert.equal(index.get(H('a')).sensitive, true);
  assert.ok(index.referencedBy(H('a'), new Set([alice.id])));
  assert.equal(index.referencedBy(H('a'), new Set([bob.id])), false);
  assert.equal(index.has(H('q')), false);

  // The same image in a post that isn't sensitive.
  const entry = await store.publish(bob, 'post', { images: [image()] });
  index.add(entry);
  assert.equal(index.get(H('a')).sensitive, false);
  assert.ok(index.referencedBy(H('a'), new Set([bob.id])));
});

test('imagesOf and variantsOf', () => {
  assert.deepEqual(imagesOf({ type: 'post', body: { text: 'x' } }), []);
  assert.deepEqual(imagesOf({ type: 'like', body: {} }), []);
  assert.deepEqual(
    variantsOf(image({ zoom: zoom(), alt: 'x' })).map((v) => [v.hash, v.role]),
    [
      [H('a'), 'display'],
      [H('z'), 'zoom'],
    ],
  );
});

// ------------------------------------------------------------ blob store

test('BlobStore stores bytes under their hash only', async () => {
  const backend = new MemoryBackend();
  const blobs = await new BlobStore(backend).open();
  const { bytes, hash } = await fakeImage(5000);
  assert.equal(await blobs.put(H('a'), bytes), false, 'wrong hash refused');
  assert.equal(blobs.has(H('a')), false);
  assert.equal(await blobs.put(hash, bytes), true);
  assert.ok(blobs.has(hash));
  assert.deepEqual(await blobs.get(hash), bytes);
  assert.equal(await blobs.get(H('b')), null);

  const reopened = await new BlobStore(backend).open();
  assert.ok(reopened.has(hash), 'kept across reopen');
  assert.deepEqual(reopened.usage(), { total: 5000, cached: 5000 });
});

test('BlobStore evicts least recently used blobs that keep() does not protect', async () => {
  const kept = await fakeImage(400, { fill: 1 });
  const old = await fakeImage(400, { fill: 2 });
  const used = await fakeImage(400, { fill: 3 });
  const fresh = await fakeImage(400, { fill: 4 });
  const blobs = await new BlobStore(new MemoryBackend(), { cacheBytes: 1000, keep: (hash) => hash === kept.hash }).open();
  for (const blob of [kept, old, used]) {
    await blobs.put(blob.hash, blob.bytes);
    await new Promise((r) => setTimeout(r, 2));
  }
  await blobs.get(used.hash); // now more recently used than `old`
  await new Promise((r) => setTimeout(r, 2));
  await blobs.put(fresh.hash, fresh.bytes);

  // Cached: old, used, fresh = 1200 > 1000: the least recently used goes.
  assert.deepEqual(await blobs.prune(), [old.hash]);
  assert.ok(blobs.has(kept.hash) && blobs.has(used.hash) && blobs.has(fresh.hash));
  assert.deepEqual(blobs.usage(), { total: 1200, cached: 800 });
  assert.deepEqual(await blobs.prune(), [], 'nothing more to do');
});
