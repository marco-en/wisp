// Messaging stage B, release 1 (docs/MESSAGING.md §18): every client accepts,
// stores, replicates and ignores `prekeys` and `chat`, the `strands` store
// exists, and the scoped `chave` / `cwant` frames have their wire format —
// all of it before anything writes any of them.
//
// What is tested here is mostly absence: that two new types in a log change
// nothing a client derives, and that a log carrying them stays readable. The
// cost of getting that wrong is in §18 — one unknown type makes every later
// message of that log look like a gap.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { BlobStore } from '../src/core/blobs.js';
import { createIdentity } from '../src/core/identity.js';
import { createMessage, signPrekeyClaim } from '../src/core/feed.js';
import { buildViews } from '../src/core/views.js';
import { Chats } from '../src/core/chats.js';
import { haveFrames, msgsFrames, parseStrandFrame, wantFrames } from '../src/net/strand-frames.js';
import { MAX_CLOCK_CHARS } from '../src/net/clock.js';
import { createNode, link, sameClock, until } from './helpers.js';

const alice = await createIdentity();
const bob = await createIdentity();
// Stands in for a rotating prekey, which is an X25519 key of its own.
const prekey = (await createIdentity()).encryptionPublicKey;

/** A `chat` body: one key entry and a padded payload, as stage B will write it. */
const chatBody = (tag = 'A', bytes = 1024) => ({
  k: [{ t: tag.repeat(11), h: 'H'.repeat(72), w: 'W'.repeat(64) }],
  c: 'C'.repeat(bytes),
});

/** A `prekeys` body for `device`, signed by it. */
async function prekeysBody(device, exp = Date.now() + 30 * 86_400_000) {
  const bundle = { ik: device.encryptionPublicKey, spk: prekey, exp };
  return { ...bundle, spkSig: await signPrekeyClaim(device.signingKey, bundle) };
}

// ------------------------------------------------------- accept and replicate

test('a log carrying chat and prekeys messages replicates whole', async () => {
  const [a, b] = await Promise.all([createNode(), createNode()]);
  await a.store.publish(a.identity, 'profile', { name: 'Alice', enc: a.identity.encryptionPublicKey });
  await a.store.publish(a.identity, 'prekeys', await prekeysBody(a.identity));
  await a.store.publish(a.identity, 'chat', chatBody());
  // The message after them is the one that would be lost if either were
  // rejected: a gap swallows everything that follows it.
  const last = await a.store.publish(a.identity, 'post', { text: 'after the new types' });

  link(a, b);
  await until(() => sameClock(a, b), { message: 'sync' });
  assert.equal(b.store.latest(a.identity.id).seq, 4);
  assert.ok(b.store.get(last.id), 'the post after the new types arrived');
  assert.deepEqual(
    b.store.entries(a.identity.id).map((entry) => entry.msg.type),
    ['profile', 'prekeys', 'chat', 'post'],
  );
});

test('a prekeys message signed by another key is refused, and the log stops there', async () => {
  const store = new Store(new MemoryBackend());
  await store.open();
  const bundle = { ik: alice.encryptionPublicKey, spk: prekey, exp: 1 };
  const forged = { ...bundle, spkSig: await signPrekeyClaim(bob.signingKey, bundle) };
  const { msg } = await createMessage(alice, null, 'prekeys', forged);
  const [result] = await store.ingestMany([JSON.parse(JSON.stringify(msg))]);
  assert.equal(result.status, 'invalid');
  assert.equal(result.reason, 'bad prekey signature');
  assert.equal(store.size, 0);
});

// ------------------------------------------------------------------- ignore

test('views derive nothing from chat and prekeys messages', async () => {
  const store = new Store(new MemoryBackend());
  await store.open();
  await store.publish(alice, 'profile', { name: 'Alice', enc: alice.encryptionPublicKey });
  await store.publish(alice, 'post', { text: 'the only post' });
  await store.publish(alice, 'prekeys', await prekeysBody(alice));
  const frame = await store.publish(alice, 'chat', chatBody());

  const v = buildViews(store, alice.id);
  assert.equal(v.nameOf(alice.id), 'Alice');
  assert.equal(v.postCountOf(alice.id), 1);
  assert.equal(v.replyCountBy(alice.id), 0);
  assert.equal(v.posts.length, 1);
  assert.equal(v.homeFeed().length, 1, 'no feed item for a frame or a bundle');
  assert.equal(v.personFeed(alice.id).length, 1);
  assert.equal(v.repliesTo(frame.id).length, 0);
  assert.deepEqual([...v.likesOf(frame.id)], []);
  assert.equal(v.threadCountOf(frame.id), 0);
});

test('the stage A conversation service ignores stage B frames', async () => {
  const backend = new MemoryBackend();
  const store = new Store(backend);
  await store.open();
  const blobs = await new BlobStore(backend).open();
  await store.publish(bob, 'profile', { name: 'Bob', enc: bob.encryptionPublicKey });
  await store.publish(bob, 'prekeys', await prekeysBody(bob));
  await store.publish(bob, 'chat', chatBody());

  const chats = await new Chats({ backend, store, blobs, identity: alice }).open();
  const view = chats.snapshot();
  assert.equal(view.conversations.length, 0, 'a chat frame is not a conversation');
  assert.equal(view.requests.length, 0, 'nor a message request');
  assert.equal(view.unreadTotal, 0);
  assert.deepEqual(await backend.loadChatMessages(), [], 'nothing opened');
  chats.stop();
});

// ------------------------------------------------------------------ strands

test('the strands store keeps logs apart from the ones this device replicates', async () => {
  const backend = new MemoryBackend();
  const store = new Store(backend);
  await store.open();
  await store.publish(alice, 'profile', { name: 'Alice', enc: alice.encryptionPublicKey });

  // A strand is an ordinary log; what makes it a strand is where it is kept.
  // (Its key exists only inside one conversation: here, Bob's stands in.)
  const first = await createMessage(bob, null, 'chat', chatBody('A'));
  const second = await createMessage(bob, { seq: 1, id: first.id }, 'chat', chatBody('B'));
  await backend.putStrandMessage({ ...second, receivedAt: 2 });
  await backend.putStrandMessage({ ...first, receivedAt: 1 });

  assert.deepEqual((await backend.loadStrand(bob.id)).map((e) => e.msg.seq), [1, 2], 'read back in seq order');
  assert.equal((await backend.loadStrands()).length, 2);
  assert.deepEqual(await backend.loadStrand(alice.id), [], 'a log with no strand entries');

  // Invisible to everything that reads the replicated logs.
  assert.deepEqual(store.authors(), [alice.id]);
  assert.deepEqual(store.clock(), { [alice.id]: 1 });
  assert.equal(store.get(first.id), undefined);
  const reopened = new Store(backend);
  await reopened.open();
  assert.deepEqual(reopened.authors(), [alice.id], 'strands are not loaded as logs');
  const v = buildViews(reopened, alice.id);
  assert.deepEqual([...v.knownAuthors()], [alice.id]);
  assert.equal(v.nameOf(bob.id), null, 'a strand is not a person');
  assert.equal(v.entryOf(first.id), null);

  await backend.deleteStrand(bob.id);
  assert.deepEqual(await backend.loadStrands(), [], 'a conversation left takes its strand with it');
});

// ----------------------------------------------------- the scoped frames

test('chave chunks a clock and the last chunk says so', () => {
  const strands = Array.from({ length: 2000 }, (_, i) => [`${i}`.padStart(43, 'S'), i + 1]);
  const frames = haveFrames(strands);
  assert.ok(frames.length > 1, 'a clock of 2000 strands needs more than one frame');
  for (const [i, frame] of frames.entries()) {
    assert.equal(frame.t, 'chave');
    assert.equal(frame.more, i < frames.length - 1 ? true : undefined);
    assert.ok(JSON.stringify(frame.have).length <= MAX_CLOCK_CHARS + 64, 'a chunk fits a frame');
  }
  assert.equal(
    frames.reduce((n, frame) => n + Object.keys(frame.have).length, 0),
    strands.length,
    'every strand is announced exactly once',
  );
});

test('cwant frames are each a complete request', () => {
  const frames = wantFrames([[alice.id, 3], [bob.id, 0]]);
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0], { t: 'cwant', have: { [alice.id]: 3, [bob.id]: 0 } });
  const parsed = parseStrandFrame(JSON.stringify(frames[0]));
  assert.equal(parsed.t, 'cwant');
  assert.equal(parsed.more, false, 'a want never promises more');
  assert.deepEqual([...parsed.have], [[alice.id, 3], [bob.id, 0]]);
});

test('cmsgs batches strand messages under the frame size', async () => {
  const big = await createMessage(bob, null, 'chat', chatBody('A', 9000));
  const msgs = Array.from({ length: 20 }, () => big.msg);
  const frames = msgsFrames(msgs);
  assert.ok(frames.length > 1, '20 full frames do not fit in one');
  assert.equal(frames.reduce((n, frame) => n + frame.msgs.length, 0), msgs.length);
  for (const frame of frames) assert.ok(JSON.stringify(frame).length <= 80 * 1024, 'a frame stays sendable');
  assert.deepEqual(msgsFrames([]), [], 'nothing to send, no frame');
});

test('a strand frame is parsed strictly, and anything else is dropped', () => {
  const have = { [alice.id]: 2 };
  assert.deepEqual([...parseStrandFrame(JSON.stringify({ t: 'chave', have, more: true })).have], [[alice.id, 2]]);
  assert.equal(parseStrandFrame(JSON.stringify({ t: 'chave', have, more: true })).more, true);
  assert.equal(parseStrandFrame(JSON.stringify({ t: 'chave', have })).more, false);

  // Bad entries inside a clock cost the entry, not the frame.
  const mixed = parseStrandFrame(JSON.stringify({ t: 'chave', have: { [alice.id]: 2, nope: 1, [bob.id]: -1 } }));
  assert.deepEqual([...mixed.have], [[alice.id, 2]]);

  for (const data of [
    'not json',
    JSON.stringify(null),
    JSON.stringify([1, 2]),
    JSON.stringify({ t: 'hello', have }), // a gossip frame has no business here
    JSON.stringify({ t: 'chave' }),
    JSON.stringify({ t: 'chave', have: [1] }),
    JSON.stringify({ t: 'cmsgs', msgs: [] }),
    JSON.stringify({ t: 'cmsgs', msgs: 'one' }),
    JSON.stringify({ t: 'cmsgs' }),
    `{"t":"chave","have":{},"pad":"${'x'.repeat(600 * 1024)}"}`,
    42,
    null,
    undefined,
  ]) {
    assert.equal(parseStrandFrame(data), null, `dropped: ${String(data).slice(0, 40)}`);
  }

  // Unknown fields are ignored, as everywhere else on the wire, so stage C
  // can add one without a protocol bump.
  assert.ok(parseStrandFrame(JSON.stringify({ t: 'cwant', have, epoch: 7 })));
});
