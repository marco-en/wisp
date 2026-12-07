import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utf8, canonicalize } from '../src/core/encoding.js';
import { seal, sign } from '../src/core/crypto.js';
import { createIdentity } from '../src/core/identity.js';
import { createMessage, verifyMessage, messageId, isValidBody, signDeviceClaim, MESSAGE_TYPES, LIMITS } from '../src/core/feed.js';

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
  const proof = await signDeviceClaim(bob.signingKey, alice.id);
  const link = { key: bob.id, name: 'Phone', active: true, proof };
  const unlink = { key: bob.id, name: 'Phone', active: false, upTo: 3 };

  const ref = { id: msgId, author: bob.id };
  const valid = {
    profile: [profileBody(), { name: 'A', enc: alice.encryptionPublicKey }],
    post: [
      { text: 'hello' },
      { text: 'x'.repeat(LIMITS.postLength) },
      { text: 'a reply', reply: { parent: ref, root: ref } },
      { text: 'a quote', quote: ref },
      { text: 'both', reply: { parent: ref, root: { id: msgId, author: alice.id } }, quote: ref },
    ],
    follow: [{ target: bob.id, following: true }, { target: bob.id, following: false }],
    like: [{ target: msgId, value: true }],
    rewisp: [{ target: ref, value: true }, { target: ref, value: false }],
    dm: [box],
    device: [link, unlink, { ...unlink, upTo: 0 }],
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
    post: [
      { text: ' \n ' },
      { text: 'x'.repeat(LIMITS.postLength + 1) },
      { text: 5 },
      {},
      { reply: { parent: ref, root: ref } }, // a reply still needs text or images
      { quote: ref }, // a quote with nothing of its own is a rewisp
      { text: 'x', reply: { parent: ref } },
      { text: 'x', reply: { parent: ref, root: ref, extra: 1 } },
      { text: 'x', reply: { parent: ref, root: msgId } },
      { text: 'x', reply: ref },
      { text: 'x', quote: { id: msgId } },
      { text: 'x', quote: { id: msgId, author: bob.id, extra: 1 } },
      { text: 'x', quote: { id: msgId.slice(1), author: bob.id } },
      { text: 'x', quote: msgId },
    ],
    follow: [{ target: 'bob', following: true }, { target: bob.id, following: 'yes' }],
    like: [{ target: bob.id.slice(1), value: true }, { target: msgId }],
    rewisp: [
      { target: msgId, value: true }, // a bare message id resolves to nothing
      { target: ref },
      { target: ref, value: 'yes' },
      { target: { id: msgId, author: 'bob' }, value: true },
      { target: ref, value: true, extra: 1 },
    ],
    dm: [
      { ...box, to: bob.id },
      { ...box, keys: [] },
      { ...box, keys: Array(9).fill(box.keys[0]) },
      { ...box, keys: [{ ...box.keys[0], to: bob.id }] },
      { ...box, iv: 'short' },
      { ...box, ct: 'x'.repeat(LIMITS.sealedCiphertextLength + 1) },
    ],
    device: [
      { ...link, proof: undefined },
      { ...link, upTo: 3 },
      { ...link, active: 'yes' },
      { ...link, key: 'short' },
      { ...link, name: ' ' },
      { ...link, name: 'x'.repeat(LIMITS.nameLength + 1) },
      { ...link, extra: 1 },
      { ...unlink, upTo: undefined },
      { ...unlink, upTo: -1 },
      { ...unlink, upTo: 1.5 },
      { ...unlink, proof },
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

test('a device message links a key only with that key\'s proof for this log', async () => {
  const carol = await createIdentity();
  const link = async (body) => (await createMessage(alice, null, 'device', body)).msg;
  const proof = await signDeviceClaim(bob.signingKey, alice.id);
  assert.equal((await verifyMessage(await link({ key: bob.id, name: 'Phone', active: true, proof }))).ok, true);

  // Bob agreed to be Carol's device, not Alice's; and Carol can't vouch for Bob.
  const forCarol = await signDeviceClaim(bob.signingKey, carol.id);
  assert.equal((await verifyMessage(await link({ key: bob.id, name: 'Phone', active: true, proof: forCarol }))).reason, 'bad device proof');
  const byCarol = await signDeviceClaim(carol.signingKey, alice.id);
  assert.equal((await verifyMessage(await link({ key: bob.id, name: 'Phone', active: true, proof: byCarol }))).reason, 'bad device proof');

  // Removing a device needs no proof; a log can't list itself.
  assert.equal((await verifyMessage(await link({ key: bob.id, name: 'Phone', active: false, upTo: 0 }))).ok, true);
  const self = await link({ key: alice.id, name: 'Me', active: false, upTo: 0 });
  assert.equal((await verifyMessage(self)).ok, false);
});
