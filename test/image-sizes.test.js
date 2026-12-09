import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitSize, planImage, sourceProblem, IMAGE_RULES } from '../src/ui/lib/image-sizes.js';
import { LIMITS } from '../src/core/feed.js';

test('a 12 MP photo gets a 1280 px display version and a 2560 px zoom version', () => {
  assert.deepEqual(planImage(4000, 3000), { display: { width: 1280, height: 960 }, zoom: { width: 2560, height: 1920 } });
  assert.deepEqual(planImage(3000, 4000), { display: { width: 960, height: 1280 }, zoom: { width: 1920, height: 2560 } });
});

test('sources up to 1600 px get no zoom version; nothing is upscaled', () => {
  assert.deepEqual(planImage(1600, 1000), { display: { width: 1280, height: 800 }, zoom: null });
  assert.deepEqual(planImage(800, 600), { display: { width: 800, height: 600 }, zoom: null });
  assert.deepEqual(planImage(1, 1), { display: { width: 1, height: 1 }, zoom: null });
});

test('a zoom version only as large as the source', () => {
  assert.deepEqual(planImage(2000, 1500), { display: { width: 1280, height: 960 }, zoom: { width: 2000, height: 1500 } });
});

test('very tall images cap the short side instead, within the protocol limit', () => {
  // A 1:5 comic strip: short side 960 for display; the zoom version stops at the 8192 px protocol limit.
  assert.deepEqual(planImage(2000, 10000), { display: { width: 960, height: 4800 }, zoom: { width: 1638, height: 8192 } });
  const wide = fitSize(30000, 2000, IMAGE_RULES.display);
  assert.ok(wide.width <= LIMITS.imageSide && wide.height >= 1);
  // 3:1 exactly is not "tall": the long side rule applies.
  assert.deepEqual(fitSize(3000, 1000, IMAGE_RULES.display), { width: 1280, height: 427 });
});

// The reason is an ImageError: English for anyone reading the console, plus a
// code and its values, which is what the interface translates (i18n/errors.js).
test('sources that are too large are refused with a reason', () => {
  assert.equal(sourceProblem({ size: 5_000_000, width: 4000, height: 3000 }), null);

  const big = sourceProblem({ size: 41 * 1024 * 1024, width: 4000, height: 3000 });
  assert.match(big.message, /40 MB/);
  assert.equal(big.code, 'image.tooManyBytes');
  assert.deepEqual(big.params, { max: 40 });

  const dense = sourceProblem({ size: 1000, width: 10000, height: 6000 });
  assert.match(dense.message, /50 megapixels/);
  assert.equal(dense.code, 'image.tooManyPixels');
  assert.deepEqual(dense.params, { max: 50 });

  const empty = sourceProblem({ size: 1000, width: 0, height: 10 });
  assert.match(empty.message, /empty/);
  assert.equal(empty.code, 'image.emptyImage');
});
