import { test } from 'node:test';
import assert from 'node:assert/strict';
import { b64url, fromB64url, canonicalize, randomId, isB64url, utf8, fromUtf8, concatBytes } from '../src/core/encoding.js';

test('b64url round-trips and matches Node base64url', () => {
  for (let len = 0; len < 70; len++) {
    const bytes = crypto.getRandomValues(new Uint8Array(len));
    const enc = b64url(bytes);
    assert.equal(enc, Buffer.from(bytes).toString('base64url'));
    assert.deepEqual(fromB64url(enc), bytes);
  }
});

test('fromB64url rejects malformed input', () => {
  assert.throws(() => fromB64url('abc+'));
  assert.throws(() => fromB64url('ab/c'));
  assert.throws(() => fromB64url('abc='));
  assert.throws(() => fromB64url('abcde')); // length % 4 === 1 is never valid
  assert.throws(() => fromB64url(42));
});

test('isB64url checks alphabet and optional length', () => {
  assert.ok(isB64url('aZ09-_'));
  assert.ok(isB64url('abcd', 4));
  assert.ok(!isB64url('abcd', 5));
  assert.ok(!isB64url('ab cd'));
  assert.ok(!isB64url(null));
});

test('canonicalize sorts keys at every level and drops undefined', () => {
  const a = { b: 1, a: { d: [3, { z: 1, y: 2 }], c: 'x' }, u: undefined };
  assert.equal(canonicalize(a), '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}');
  const reordered = { a: { c: 'x', d: [3, { y: 2, z: 1 }] }, b: 1 };
  assert.equal(canonicalize(a), canonicalize(reordered));
});

test('canonicalize matches JSON.stringify for scalars and unicode', () => {
  for (const v of [null, true, false, 0, -1.5, 1e21, '', 'é😀\n"\\', ' ']) {
    assert.equal(canonicalize(v), JSON.stringify(v));
  }
});

test('canonicalize rejects non-JSON values', () => {
  for (const v of [NaN, Infinity, new Date(), new Map(), () => 1, 1n, Symbol('x')]) {
    assert.throws(() => canonicalize(v));
  }
  assert.throws(() => canonicalize({ nested: { bad: NaN } }));
});

test('randomId has the requested length and alphabet', () => {
  const ids = new Set();
  for (let i = 0; i < 200; i++) {
    const id = randomId(20);
    assert.match(id, /^[0-9a-zA-Z]{20}$/);
    ids.add(id);
  }
  assert.equal(ids.size, 200);
});

test('utf8 helpers and concatBytes', () => {
  assert.equal(fromUtf8(utf8('ciao 😀')), 'ciao 😀');
  assert.throws(() => fromUtf8(new Uint8Array([0xff])));
  assert.deepEqual(concatBytes(new Uint8Array([1]), new Uint8Array([2, 3])), new Uint8Array([1, 2, 3]));
});
