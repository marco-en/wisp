// The ratchet behind a stage B conversation (docs/MESSAGING.md §4, §19):
// X3DH over published bundles, then a Double Ratchet with header encryption
// and lookup tags.
//
// These tests work one level below sessions.js: there is no store, no log and
// no conversation here, only two pieces of session state and the frames they
// pass. That is the level at which the properties worth pinning live — a
// message key that works once, a chain that survives reordering, a frame that
// opens for nobody but the session it was written for.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { b64url, fromB64url, fromUtf8, utf8 } from '../src/core/encoding.js';
import { agree, gcmDecrypt, gcmEncrypt, generateX25519 } from '../src/core/crypto.js';
import { createIdentity } from '../src/core/identity.js';
import {
  HEADER_BYTES,
  HEADER_WITH_EK_BYTES,
  PRECOMPUTED_TAGS,
  SKIPPED_MAX,
  convoIdOf,
  freshWindow,
  initialHeaderKey,
  initiate,
  openHeader,
  prefer,
  receiveEntry,
  receiveInitial,
  send,
  sessionAD,
} from '../src/core/ratchet.js';

/** A device: a log id of the right shape, and the messaging keys it would publish. */
async function device(root) {
  const identity = await createIdentity();
  return { root, log: identity.author, ik: await generateX25519(), spk: await generateX25519() };
}

/**
 * Two devices about to talk. `pair.start()` is the initiator's session;
 * `pair.answer(entry)` is the responder's, built from a first frame as
 * sessions.js builds one.
 */
async function pair({ sameRoot = false } = {}) {
  const rootA = (await createIdentity()).id;
  const rootB = sameRoot ? rootA : (await createIdentity()).id;
  const a = await device(rootA);
  const b = await device(rootB);
  const convo = await convoIdOf(rootA, rootB);
  const ad = sessionAD({ rootA, deviceA: a.log, ikA: a.ik.x, rootB, deviceB: b.log, ikB: b.ik.x, convo });
  return {
    a,
    b,
    convo,
    ad,
    start: (overrides = {}) =>
      initiate({ convo, remote: b.log, ad, ourIk: a.ik, theirIk: b.ik.x, theirSpk: b.spk.x, ...overrides }),
    // sessions.js derives the header key from its own prekey and the sender's
    // published ik, so a test overriding either gets the key that goes with it.
    answer: async (entry, overrides = {}) => {
      const options = { convo, remote: a.log, ad, ourIk: b.ik, ourSpk: b.spk, theirIk: a.ik.x, entry, ...overrides };
      return receiveInitial({ ...options, headerKey: await initialHeaderKey(await agree(options.ourSpk, options.theirIk)) });
    },
  };
}

/** One key entry of a `chat` body, as sessions.js would build it, wrapping `text`. */
async function write(state, text) {
  const sent = await send(state);
  const w = b64url(await gcmEncrypt(fromB64url(sent.mk), fromB64url(sent.nonce), utf8(text), fromB64url(state.ad)));
  return { state: sent.state, entry: { t: sent.tag, h: sent.h, w }, n: sent.n };
}

/** Read one entry with a session: { state, text }, or null. */
async function read(state, entry, options = {}) {
  const got = await receiveEntry(state, entry, { window: freshWindow(state), ...options });
  if (!got) return null;
  const plain = await gcmDecrypt(fromB64url(got.mk), fromB64url(got.nonce), fromB64url(entry.w), fromB64url(state.ad));
  return { state: got.state, text: fromUtf8(plain), n: got.n, stepped: got.stepped };
}

/** The same, for the first frame of a session. */
async function readFirst(pair, entry) {
  const got = await pair.answer(entry);
  if (!got) return null;
  const plain = await gcmDecrypt(fromB64url(got.mk), fromB64url(got.nonce), fromB64url(entry.w), pair.ad);
  return { state: got.state, text: fromUtf8(plain), n: got.n };
}

// ------------------------------------------------------------------- X3DH

test('X3DH over published bundles gives both sides the same first message key', async () => {
  const two = await pair();
  const alice = await two.start();
  const first = await write(alice, 'the first thing I said');
  const bob = await readFirst(two, first.entry);
  assert.ok(bob, 'the responder could answer the handshake');
  assert.equal(bob.text, 'the first thing I said');
  assert.equal(bob.n, 0);
  // Neither side had anything but the other's published keys to start from.
  assert.equal(alice.role, 'a');
  assert.equal(bob.state.role, 'b');
  assert.equal(bob.state.remote, two.a.log);
});

test('the first frames carry the ephemeral and later ones do not', async () => {
  const two = await pair();
  let alice = await two.start();
  const first = await write(alice, 'one');
  alice = first.state;
  // 70 bytes of header while the ephemeral travels: 86 of ciphertext, which is
  // 115 base64url characters — the longest `isChatBody` accepts for `h` (§5).
  assert.equal(first.entry.h.length, 115);
  assert.equal(HEADER_WITH_EK_BYTES, 70);

  const bob = await readFirst(two, first.entry);
  const reply = await write(bob.state, 'two');
  const back = await read(alice, reply.entry);
  assert.equal(back.text, 'two');
  alice = back.state;

  // They answered, so the handshake is over and the ephemeral stops travelling.
  const third = await write(alice, 'three');
  assert.equal(third.entry.h.length, 72, 'the shortest header `isChatBody` accepts');
  assert.equal(HEADER_BYTES, 38);
  assert.equal((await read(reply.state, third.entry)).text, 'three');
});

test('a handshake with other additional data opens nothing', async () => {
  const two = await pair();
  const first = await write(await two.start(), 'for one conversation only');
  // The same frame, answered as if it belonged to another conversation: one
  // field of the AD differs, which is all it takes (§4.3).
  const elsewhere = sessionAD({
    rootA: two.a.root,
    deviceA: two.a.log,
    ikA: two.a.ik.x,
    rootB: two.b.root,
    deviceB: two.b.log,
    ikB: two.b.ik.x,
    convo: await convoIdOf(two.a.root, (await createIdentity()).id),
  });
  assert.equal(await two.answer(first.entry, { ad: elsewhere }), null);
  // And with another device's prekey, which is what a frame for someone else
  // looks like from here.
  const other = await generateX25519();
  assert.equal(await two.answer(first.entry, { ourSpk: other }), null);
});

test('a frame carries no readable session for a stranger holding every public value', async () => {
  const two = await pair();
  const first = await write(await two.start(), 'private');
  const outsider = await pair();
  assert.equal(await read(await outsider.start(), first.entry), null);
  assert.equal(await outsider.answer(first.entry), null);
});

// --------------------------------------------------------------- the ratchet

test('the ratchet turns on every round trip, and both sides keep up', async () => {
  const two = await pair();
  let alice = await two.start();
  const first = await write(alice, 'a0');
  alice = first.state;
  let bob = (await readFirst(two, first.entry)).state;

  const said = [];
  for (let i = 0; i < 6; i++) {
    const fromBob = await write(bob, `b${i}`);
    bob = fromBob.state;
    const atAlice = await read(alice, fromBob.entry);
    assert.ok(atAlice, `alice read b${i}`);
    said.push(atAlice.text);
    alice = atAlice.state;

    const fromAlice = await write(alice, `a${i + 1}`);
    alice = fromAlice.state;
    const atBob = await read(bob, fromAlice.entry);
    assert.ok(atBob, `bob read a${i + 1}`);
    said.push(atBob.text);
    bob = atBob.state;
  }
  assert.deepEqual(said, ['b0', 'a1', 'b1', 'a2', 'b2', 'a3', 'b3', 'a4', 'b4', 'a5', 'b5', 'a6']);
  // Every round trip is a DH ratchet step, which is what post-compromise
  // security is made of: the root key is not the one it started with.
  assert.notEqual(alice.rk, first.state.rk);
  assert.equal(alice.skipped.length, 0, 'nothing was skipped: everything arrived in order');
});

test('frames read out of order are read, and no message key works twice', async () => {
  const two = await pair();
  let alice = await two.start();
  const frames = [];
  for (const text of ['one', 'two', 'three', 'four']) {
    const written = await write(alice, text);
    alice = written.state;
    frames.push(written.entry);
  }
  let bob = (await readFirst(two, frames[0])).state;

  // Backwards, which is the worst order there is.
  const third = await read(bob, frames[3]);
  assert.equal(third.text, 'four');
  bob = third.state;
  assert.equal(bob.skipped.length, 2, 'the two it jumped over are kept aside');

  const second = await read(bob, frames[2]);
  assert.equal(second.text, 'three');
  bob = second.state;
  const first = await read(bob, frames[1]);
  assert.equal(first.text, 'two');
  bob = first.state;
  assert.equal(bob.skipped.length, 0, 'and are spent as they arrive');

  // A key is used once. Nothing is left to read any of them again.
  for (const entry of frames) assert.equal(await read(bob, entry), null, 'no key for a second reading');
});

test('a gap wider than the precomputed tags is crossed, but only on the deep pass', async () => {
  const two = await pair();
  let alice = await two.start();
  const first = await write(alice, 'the first');
  alice = first.state;
  let bob = (await readFirst(two, first.entry)).state;

  const gap = PRECOMPUTED_TAGS + 40;
  let far = null;
  for (let i = 0; i < gap; i++) {
    const written = await write(alice, `lost ${i}`);
    alice = written.state;
    far = written;
  }
  // The tag of a frame that far ahead is in no window derived in advance, so
  // the cheap pass — the one every frame in the network gets — does not find it.
  assert.equal(await read(bob, far.entry), null, 'not found by the cheap pass');
  const found = await read(bob, far.entry, { deep: true });
  assert.ok(found, 'found when nothing else in the frame matched');
  assert.equal(found.text, `lost ${gap - 1}`);
  assert.equal(found.n, gap);
  bob = found.state;
  assert.ok(bob.skipped.length <= SKIPPED_MAX, 'and what is kept aside stays under the cap');
  assert.equal(bob.skipped.length, gap - 1);
});

test('a chain that ends leaves its keys behind, so a late frame still opens', async () => {
  const two = await pair();
  let alice = await two.start();
  const held = [];
  for (const text of ['x1', 'x2', 'x3']) {
    const written = await write(alice, text);
    alice = written.state;
    held.push(written.entry);
  }
  let bob = (await readFirst(two, held[0])).state;

  // Bob answers without having read x2 and x3: his chain ends with two of
  // Alice's messages unread, and Alice's next frame says how long it was.
  const reply = await write(bob, 'answered early');
  bob = reply.state;
  const atAlice = await read(alice, reply.entry);
  alice = atAlice.state;
  const after = await write(alice, 'and on we go');
  alice = after.state;

  const stepped = await read(bob, after.entry);
  assert.equal(stepped.text, 'and on we go');
  assert.equal(stepped.stepped, true, 'a new chain: the sender took a ratchet step');
  bob = stepped.state;
  assert.equal(bob.skipped.length, 2, 'the two it never read are kept, with the chain they belong to');

  for (const [i, entry] of [held[1], held[2]].entries()) {
    const late = await read(bob, entry);
    assert.ok(late, `x${i + 2} still opens`);
    assert.equal(late.text, `x${i + 2}`);
    bob = late.state;
  }
  assert.equal(bob.skipped.length, 0);
});

// ----------------------------------------------------------------- headers

test('a header opens for its own key and message number, and nothing else', async () => {
  const two = await pair();
  const alice = await two.start();
  const first = await write(alice, 'hello');
  const headerKey = await initialHeaderKey(await agree(two.b.spk, two.a.ik.x));

  const header = await openHeader(headerKey, first.entry.h, two.ad, 0);
  assert.ok(header, 'the right key at the right number');
  assert.equal(header.n, 0);
  assert.equal(header.pn, 0);
  assert.equal(header.dh, alice.dhs.x, "the sender's current ratchet key");
  assert.equal(header.e, alice.ek.x, 'and the ephemeral the handshake needs');

  assert.equal(await openHeader(headerKey, first.entry.h, two.ad, 1), null, 'another message number');
  assert.equal(await openHeader(alice.rk, first.entry.h, two.ad, 0), null, 'another key');
  assert.equal(await openHeader(headerKey, first.entry.h, new Uint8Array(224), 0), null, 'other additional data');
});

// ------------------------------------------------------------- collisions

test('two sides starting at once end up sending on the same session', async () => {
  // Alice and Bob both write first, so each holds a session it started and a
  // session it answered. Both have to pick the same one to send on, or the
  // ratchet never turns and post-compromise security never arrives.
  const rootA = (await createIdentity()).id;
  const rootB = (await createIdentity()).id;
  const a = await device(rootA);
  const b = await device(rootB);
  const convo = await convoIdOf(rootA, rootB);
  const adAB = sessionAD({ rootA, deviceA: a.log, ikA: a.ik.x, rootB, deviceB: b.log, ikB: b.ik.x, convo });
  const adBA = sessionAD({ rootA: rootB, deviceA: b.log, ikA: b.ik.x, rootB: rootA, deviceB: a.log, ikB: a.ik.x, convo });

  const aliceStarted = await initiate({ convo, remote: b.log, ad: adAB, ourIk: a.ik, theirIk: b.ik.x, theirSpk: b.spk.x });
  const bobStarted = await initiate({ convo, remote: a.log, ad: adBA, ourIk: b.ik, theirIk: a.ik.x, theirSpk: a.spk.x });

  const fromAlice = await write(aliceStarted, 'mine first');
  const fromBob = await write(bobStarted, 'no, mine');
  const bobAnswered = await receiveInitial({
    convo,
    remote: a.log,
    ad: adAB,
    ourIk: b.ik,
    ourSpk: b.spk,
    theirIk: a.ik.x,
    headerKey: await initialHeaderKey(await agree(b.spk, a.ik.x)),
    entry: fromAlice.entry,
  });
  const aliceAnswered = await receiveInitial({
    convo,
    remote: b.log,
    ad: adBA,
    ourIk: a.ik,
    ourSpk: a.spk,
    theirIk: b.ik.x,
    headerKey: await initialHeaderKey(await agree(a.spk, b.ik.x)),
    entry: fromBob.entry,
  });
  assert.ok(bobAnswered && aliceAnswered, 'both frames were read');

  const alicePicks = prefer([fromAlice.state, aliceAnswered.state], a.log);
  const bobPicks = prefer([fromBob.state, bobAnswered.state], b.log);
  const winner = a.log < b.log ? a.log : b.log;
  assert.equal(alicePicks.role === 'a' ? a.log : b.log, winner);
  assert.equal(bobPicks.role === 'a' ? b.log : a.log, winner);

  // And the session both chose does carry a conversation.
  let left = alicePicks;
  let right = bobPicks;
  for (let i = 0; i < 3; i++) {
    const out = await write(left, `ping ${i}`);
    left = out.state;
    const got = await read(right, out.entry);
    assert.ok(got, `the agreed session carried ping ${i}`);
    assert.equal(got.text, `ping ${i}`);
    right = got.state;
    [left, right] = [right, left];
  }
});

test('a session cannot send until it has something to send with', async () => {
  const two = await pair();
  const alice = await two.start();
  const first = await write(alice, 'hello');
  // The responder's session is built by reading, and reading is what gives it
  // a sending chain; before that there is nothing to send under.
  const bob = await readFirst(two, first.entry);
  assert.ok(bob.state.cks, 'reading the first frame gave it one');
  assert.equal(prefer([{ ...bob.state, cks: null }], two.b.log), null);
});

test('notes to self are a session between two devices of one person', async () => {
  // Both devices belong to one root, so the conversation id is that person
  // with themselves; nothing else about the handshake changes.
  const two = await pair({ sameRoot: true });
  assert.equal(two.a.root, two.b.root);
  const first = await write(await two.start(), 'a note to myself');
  const read = await readFirst(two, first.entry);
  assert.equal(read.text, 'a note to myself');
});
