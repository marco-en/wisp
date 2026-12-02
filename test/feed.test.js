import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utf8, canonicalize } from '../src/core/encoding.js';
import { seal, sign } from '../src/core/crypto.js';
import { createIdentity } from '../src/core/identity.js';
import { createMessage, verifyMessage, messageId, isValidBody, MESSAGE_TYPES, LIMITS } from '../src/core/feed.js';

const alice = await createIdentity();
const bob = await createIdentity();

const profileBody = (id = alice) => ({ name: 'Alice', bio: 'hi', enc: id.encryptionPublicKey });

test('first message: seq 1, prev null, valid signature, stable id', async () => {
  const { id, msg } = await createMessage(alice, null, 'profile', profileBody(), { ts: 1000 });
  assert.equal(msg.author, alice.id);
  assert.equal(msg.seq, 1);
  assert.equal(msg.prev, null);
  assert.equal(msg.ts, 1000);

  const result = await verifyMessage(msg);
  assert.deepEqual(result, { ok: true, id });
  assert.equal(await messageId(msg), id);
});

test('second message links to the first', async () => {
  const first = await createMessage(alice, null, 'post', { text: 'one' });
  const second = await createMessage(alice, { seq: 1, id: first.id }, 'post', { text: 'two' });
  assert.equal(second.msg.seq, 2);
  assert.equal(second.msg.prev, first.id);
  assert.equal((await verifyMessage(second.msg)).ok, true);
});

test('key order does not matter for verification', async () => {
  const { id, msg } = await createMessage(alice, null, 'post', { text: 'x' });
  const shuffled = { sig: msg.sig, body: msg.body, type: msg.type, ts: msg.ts, prev: msg.prev, seq: msg.seq, author: msg.author };
  assert.deepEqual(await verifyMessage(shuffled), { ok: true, id });
});

test('any change to a signed field breaks the signature', async () => {
  const first = await createMessage(alice, null, 'post', { text: 'one' });
  const { msg } = await createMessage(alice, { seq: 1, id: first.id }, 'post', { text: 'original' });
  const variants = {
    author: { ...msg, author: bob.id },
    seq: { ...msg, seq: 3 },
    prev: { ...msg, prev: 'A'.repeat(43) },
    ts: { ...msg, ts: msg.ts + 1 },
    body: { ...msg, body: { text: 'edited' } },
    'body whitespace': { ...msg, body: { text: 'original ' } },
  };
  for (const [field, variant] of Object.entries(variants)) {
    const result = await verifyMessage(variant);
    assert.equal(result.ok, false, `changing ${field} must fail`);
  }
});

test('structural checks reject malformed messages', async () => {
  const { msg } = await createMessage(alice, null, 'post', { text: 'x' });
  const cases = {
    'extra field': { ...msg, extra: 1 },
    'missing field': (({ ts, ...rest }) => rest)(msg),
    'seq 0': { ...msg, seq: 0 },
    'seq float': { ...msg, seq: 1.5 },
    'prev on seq 1': { ...msg, prev: 'A'.repeat(43) },
    'missing prev on seq 2': { ...msg, seq: 2 },
    'negative ts': { ...msg, ts: -1 },
    'string ts': { ...msg, ts: '1' },
    'unknown type': { ...msg, type: 'poll' },
    'prototype key type': { ...msg, type: 'toString' },
    'bad sig encoding': { ...msg, sig: msg.sig.slice(1) },
    'array': [msg],
    'null': null,
  };
  for (const [name, value] of Object.entries(cases)) {
    const result = await verifyMessage(value);
    assert.equal(result.ok, false, name);
    assert.ok(result.reason, name);
  }
});

test('a validly signed message with an extra field is still rejected', async () => {
  // Fields outside the schema would be unsigned or ignored; refuse them outright.
  const unsigned = { author: alice.id, seq: 1, prev: null, ts: 1, type: 'post', body: { text: 'x' }, extra: 1 };
  const sig = await sign(alice.signingKey, utf8(canonicalize(unsigned)));
  assert.equal((await verifyMessage({ ...unsigned, sig })).ok, false);
});

test('a JSON "__proto__" key is treated as an extra field', async () => {
  const { msg } = await createMessage(alice, null, 'post', { text: 'x' });
  const parsed = JSON.parse(JSON.stringify(msg).replace('"body":{', '"body":{"__proto__":{"admin":true},'));
  assert.equal((await verifyMessage(parsed)).ok, false);
});

test('createMessage refuses invalid bodies', async () => {
  await assert.rejects(createMessage(alice, null, 'post', { text: '' }), TypeError);
  await assert.rejects(createMessage(alice, null, 'post', { text: 'x', more: 1 }), TypeError);
  await assert.rejects(createMessage(alice, null, 'nope', {}), TypeError);
});

test('body validators', async () => {
  const msgId = (await createMessage(alice, null, 'post', { text: 'x' })).id;
  const box = await seal([bob.encryptionPublicKey, alice.encryptionPublicKey], utf8('hi'));

  const valid = {
    profile: [profileBody(), { name: 'A', enc: alice.encryptionPublicKey }],
    post: [{ text: 'hello' }, { text: 'x'.repeat(LIMITS.postLength) }],
    follow: [{ target: bob.id, following: true }, { target: bob.id, following: false }],
    like: [{ target: msgId, value: true }],
    dm: [box],
  };
  const invalid = {
    profile: [
      { name: '', enc: alice.encryptionPublicKey },
      { name: '   ', enc: alice.encryptionPublicKey },
      { name: 'x'.repeat(LIMITS.nameLength + 1), enc: alice.encryptionPublicKey },
      { name: 'A', enc: 'short' },
      { name: 'A', bio: 'x'.repeat(LIMITS.bioLength + 1), enc: alice.encryptionPublicKey },
      { name: 'A', enc: alice.encryptionPublicKey, avatar: 'x' },
    ],
    post: [{ text: ' \n ' }, { text: 'x'.repeat(LIMITS.postLength + 1) }, { text: 5 }, {}],
    follow: [{ target: 'bob', following: true }, { target: bob.id, following: 'yes' }],
    like: [{ target: bob.id.slice(1), value: true }, { target: msgId }],
    dm: [
      { ...box, to: bob.id },
      { ...box, keys: [] },
      { ...box, keys: Array(9).fill(box.keys[0]) },
      { ...box, keys: [{ ...box.keys[0], to: bob.id }] },
      { ...box, iv: 'short' },
      { ...box, ct: 'x'.repeat(LIMITS.sealedCiphertextLength + 1) },
    ],
  };
  assert.deepEqual(Object.keys(valid).sort(), [...MESSAGE_TYPES].sort());
  for (const type of MESSAGE_TYPES) {
    for (const body of valid[type]) assert.equal(isValidBody(type, body), true, `${type} valid: ${JSON.stringify(body).slice(0, 60)}`);
    for (const body of invalid[type]) assert.equal(isValidBody(type, body), false, `${type} invalid: ${JSON.stringify(body).slice(0, 60)}`);
  }
});

test('a dm message round-trips through create and verify', async () => {
  const box = await seal([bob.encryptionPublicKey, alice.encryptionPublicKey], utf8('hi bob'));
  const { id, msg } = await createMessage(alice, null, 'dm', box);
  assert.deepEqual(await verifyMessage(JSON.parse(JSON.stringify(msg))), { ok: true, id });
});
