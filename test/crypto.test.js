import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utf8, fromUtf8 } from '../src/core/encoding.js';
import {
  isSupported,
  sign,
  verify,
  seal,
  open,
  encryptWithPassword,
  decryptWithPassword,
  encryptBytesWithPassword,
  decryptBytesWithPassword,
  exportKeyPairs,
  importKeyPairs,
  MAX_RECIPIENTS,
} from '../src/core/crypto.js';
import { createIdentity, identityFromKeyPairs } from '../src/core/identity.js';

const FAST = 1000; // PBKDF2 iterations for tests only

test('runtime supports Ed25519 and X25519', async () => {
  assert.equal(await isSupported(), true);
});

test('sign / verify', async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const data = utf8('hello');
  const sig = await sign(alice.signingKey, data);

  assert.equal(await verify(alice.id, sig, data), true);
  assert.equal(await verify(alice.id, sig, utf8('hellO')), false, 'tampered data');
  assert.equal(await verify(bob.id, sig, data), false, 'wrong key');
});

test('verify returns false (never throws) on malformed input', async () => {
  const alice = await createIdentity();
  const data = utf8('x');
  const sig = await sign(alice.signingKey, data);
  assert.equal(await verify('not-a-key', sig, data), false);
  assert.equal(await verify(alice.id, 'short', data), false);
  assert.equal(await verify(alice.id, sig.slice(0, -1) + '+', data), false);
  assert.equal(await verify('A'.repeat(43), sig, data), false);
});

test('seal: every recipient can open, outsiders cannot', async () => {
  const [alice, bob, eve] = await Promise.all([createIdentity(), createIdentity(), createIdentity()]);
  const box = await seal([bob.encryptionPublicKey, alice.encryptionPublicKey], utf8('secret'));

  assert.equal(fromUtf8(await open(bob.encryptionKey, bob.encryptionPublicKey, box)), 'secret');
  assert.equal(fromUtf8(await open(alice.encryptionKey, alice.encryptionPublicKey, box)), 'secret');
  assert.equal(await open(eve.encryptionKey, eve.encryptionPublicKey, box), null);
});

test('seal: the box does not name its recipients', async () => {
  const bob = await createIdentity();
  const box = await seal([bob.encryptionPublicKey], utf8('x'));
  const json = JSON.stringify(box);
  assert.ok(!json.includes(bob.encryptionPublicKey));
  assert.ok(!json.includes(bob.id));
  for (const entry of box.keys) assert.deepEqual(Object.keys(entry).sort(), ['epk', 'iv', 'wk']);
});

test('seal: tampering makes open return null', async () => {
  const bob = await createIdentity();
  const box = await seal([bob.encryptionPublicKey], utf8('secret'));
  const flip = (s) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);

  assert.equal(await open(bob.encryptionKey, bob.encryptionPublicKey, { ...box, ct: flip(box.ct) }), null);
  const badKey = { ...box.keys[0], wk: flip(box.keys[0].wk) };
  assert.equal(await open(bob.encryptionKey, bob.encryptionPublicKey, { ...box, keys: [badKey] }), null);
  assert.equal(await open(bob.encryptionKey, bob.encryptionPublicKey, null), null);
  assert.equal(await open(bob.encryptionKey, bob.encryptionPublicKey, { ...box, keys: { length: 1 } }), null);
});

test('seal: recipient limits and de-duplication', async () => {
  const bob = await createIdentity();
  await assert.rejects(seal([], utf8('x')), RangeError);
  const many = await Promise.all(Array.from({ length: MAX_RECIPIENTS + 1 }, () => createIdentity()));
  await assert.rejects(seal(many.map((i) => i.encryptionPublicKey), utf8('x')), RangeError);

  const box = await seal([bob.encryptionPublicKey, bob.encryptionPublicKey], utf8('x'));
  assert.equal(box.keys.length, 1);
});

test('password encryption round-trips', async () => {
  const box = await encryptWithPassword('correct horse', utf8('payload'), FAST);
  assert.equal(fromUtf8(await decryptWithPassword('correct horse', box)), 'payload');
});

test('password encryption rejects wrong password, tampering and bad parameters', async () => {
  const box = await encryptWithPassword('pw', utf8('payload'), FAST);
  await assert.rejects(decryptWithPassword('PW', box), /wrong password/);
  await assert.rejects(decryptWithPassword('pw', { ...box, iterations: FAST + 1 }), /wrong password/);
  await assert.rejects(decryptWithPassword('pw', { ...box, iterations: 1e9 }), /unsupported/);
  await assert.rejects(decryptWithPassword('pw', { ...box, kdf: 'scrypt' }), /unsupported/);
});

test('key pairs export and import, and still sign, verify and decrypt', async () => {
  const alice = await createIdentity();
  const exported = await exportKeyPairs(alice.keyPairs);
  const again = await identityFromKeyPairs(await importKeyPairs(exported));
  assert.equal(again.id, alice.id);
  assert.equal(again.encryptionPublicKey, alice.encryptionPublicKey);
  const sig = await sign(again.signingKey, utf8('x'));
  assert.equal(await verify(alice.id, sig, utf8('x')), true);
  const box = await seal([alice.encryptionPublicKey], utf8('secret'));
  assert.equal(fromUtf8(await open(again.encryptionKey, again.encryptionPublicKey, box)), 'secret');
  assert.deepEqual(await exportKeyPairs(again.keyPairs), exported, 'imported keys are extractable');
});

test('importing keys refuses malformed values and mismatched halves', async () => {
  const [alice, bob] = await Promise.all([createIdentity(), createIdentity()]);
  const a = await exportKeyPairs(alice.keyPairs);
  const b = await exportKeyPairs(bob.keyPairs);
  await assert.rejects(importKeyPairs({ ...a, signing: { d: a.signing.d, x: b.signing.x } }));
  await assert.rejects(importKeyPairs({ ...a, encryption: { d: a.encryption.d, x: b.encryption.x } }));
  await assert.rejects(importKeyPairs({ ...a, signing: { d: 'short', x: a.signing.x } }), /malformed/);
  await assert.rejects(importKeyPairs({}), /malformed/);
});

test('binary password encryption round-trips and refuses tampering', async () => {
  const { params, ct } = await encryptBytesWithPassword('pw', utf8('payload'), FAST);
  assert.ok(ct instanceof Uint8Array);
  assert.equal(fromUtf8(await decryptBytesWithPassword('pw', params, ct)), 'payload');
  const flipped = ct.slice();
  flipped[0] ^= 1;
  await assert.rejects(decryptBytesWithPassword('pw', params, flipped), /wrong password/);
  await assert.rejects(decryptBytesWithPassword('pw', { ...params, salt: '!' }, ct), /unsupported/);
});

test('passwords are Unicode-normalized', async () => {
  const composed = 'café';
  const decomposed = 'café';
  const box = await encryptWithPassword(composed, utf8('x'), FAST);
  assert.equal(fromUtf8(await decryptWithPassword(decomposed, box)), 'x');
});
