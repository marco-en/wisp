// Direct messages (docs/MESSAGING.md, stage A): what a sealed payload may
// hold, who can open one, who it counts as being from, and the service that
// turns `dm` messages into conversations and writes new ones.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { BlobStore } from '../src/core/blobs.js';
import { createIdentity } from '../src/core/identity.js';
import { Chats, ChatError, encKeyOf } from '../src/core/chats.js';
import {
  CHAT_LIMITS,
  MAX_PAYLOAD_BYTES,
  PAD_BUCKETS,
  decryptImage,
  encryptImage,
  isPayload,
  openPayload,
  pad,
  payloadOf,
  plaintextOf,
  readMessage,
  sealPayload,
  unpad,
  versionsOf,
} from '../src/core/chat.js';
import { LIMITS, isValidBody } from '../src/core/feed.js';
import { createDevice } from './helpers.js';

/** An identity with a store of its own, a blob store, and a profile published. */
async function createPerson(name = 'Someone') {
  const identity = await createIdentity();
  const backend = new MemoryBackend();
  const store = new Store(backend);
  await store.open();
  const blobs = await new BlobStore(backend).open();
  await store.publish(identity, 'profile', { name, enc: identity.encryptionPublicKey });
  const chats = await new Chats({ backend, store, blobs, identity }).open();
  return { identity, backend, store, blobs, chats };
}

/** Copy every message of `from`'s logs into `to`'s store, as gossip would. */
async function deliver(from, to) {
  const msgs = from.store.authors().flatMap((author) => from.store.entries(author).map((entry) => entry.msg));
  return to.store.ingestMany(msgs);
}

/** Wait until `predicate()` holds, letting the chat service's queue drain. */
async function settle(predicate, label = 'condition') {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ---------------------------------------------------------------- padding

test('a payload is padded to a size bucket, so its length says little', () => {
  assert.deepEqual(
    [1, 10, 255, 256, 257, 1023, 5000].map((n) => pad(new Uint8Array(n).fill(65)).length),
    [256, 256, 256, 1024, 1024, 1024, MAX_PAYLOAD_BYTES],
  );
  // The separator needs a byte of its own, so a payload exactly a bucket long
  // goes up to the next one.
  assert.equal(pad(new Uint8Array(256).fill(65)).length, 1024);
  assert.throws(() => pad(new Uint8Array(MAX_PAYLOAD_BYTES).fill(65)), RangeError);
  assert.equal(PAD_BUCKETS[PAD_BUCKETS.length - 1], MAX_PAYLOAD_BYTES);
});

test('padding round-trips, and canonical JSON never contains the separator', () => {
  const payload = payloadOf({ from: 'a'.repeat(43), to: 'b'.repeat(43), text: 'hello\u0000there' });
  const plaintext = plaintextOf(payload);
  assert.equal(plaintext.length, 256);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(unpad(plaintext))), payload);
  // The text's own NUL was escaped by JSON, so it did not end the payload.
  assert.equal(JSON.parse(new TextDecoder().decode(unpad(plaintext))).text, 'hello\u0000there');
});

// ---------------------------------------------------------------- the payload

test('a payload is refused unless every field is exactly what it should be', () => {
  const from = 'a'.repeat(43);
  const to = 'b'.repeat(43);
  assert.ok(isPayload({ v: 1, from, to, text: 'hi' }));
  assert.ok(!isPayload({ v: 1, from, to })); // nothing in it
  assert.ok(!isPayload({ v: 2, from, to, text: 'hi' })); // another version
  assert.ok(!isPayload({ v: 1, from, to, text: '   ' })); // whitespace only
  assert.ok(!isPayload({ v: 1, from, to, text: 'x'.repeat(CHAT_LIMITS.textLength + 1) }));
  assert.ok(!isPayload({ v: 1, from, to: 'short', text: 'hi' }));
  assert.ok(!isPayload({ v: 1, from, to, text: 'hi', extra: 1 })); // a field we don't know
  assert.ok(!isPayload({ v: 1, from, to, images: [] })); // empty list
});

test('an attachment is refused unless its ciphertext is described properly', () => {
  const from = 'a'.repeat(43);
  const to = 'b'.repeat(43);
  const image = {
    hash: 'h'.repeat(43),
    key: 'k'.repeat(43),
    type: 'image/webp',
    width: 1280,
    height: 960,
    bytes: 5000,
    thumb: 'A'.repeat(40),
  };
  assert.ok(isPayload({ v: 1, from, to, images: [image] }));
  assert.ok(!isPayload({ v: 1, from, to, images: [{ ...image, key: 'short' }] }));
  assert.ok(!isPayload({ v: 1, from, to, images: [{ ...image, type: 'image/gif' }] }));
  assert.ok(!isPayload({ v: 1, from, to, images: [{ ...image, bytes: 0 }] })); // smaller than the overhead
  assert.ok(!isPayload({ v: 1, from, to, images: [{ ...image, bytes: CHAT_LIMITS.imageBytes + 1 }] }));
  assert.ok(!isPayload({ v: 1, from, to, images: [image, image] })); // the same blob twice
  const { thumb, ...version } = image;
  assert.ok(!isPayload({ v: 1, from, to, images: [{ ...image, zoom: version }] })); // zoom = display
  assert.ok(!isPayload({ v: 1, from, to, images: [{ ...image, zoom: { ...image, hash: 'z'.repeat(43) } }] })); // a thumb in the zoom
  assert.ok(isPayload({ v: 1, from, to, images: [{ ...image, zoom: { ...version, hash: 'z'.repeat(43) } }] }));
  assert.ok(!isPayload({ v: 1, from, to, images: Array.from({ length: 5 }, (_, i) => ({ ...image, hash: String(i).repeat(43) })) }));
});

// ---------------------------------------------------------------- sealing

test('a DM opens for its reader and for its sender, and for nobody else', async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const carol = await createIdentity();
  const payload = payloadOf({ from: alice.id, to: bob.id, text: 'only for you' });
  const body = await sealPayload({ recipientEnc: bob.encryptionPublicKey, ownEnc: alice.encryptionPublicKey, payload });

  assert.ok(isValidBody('dm', body), 'the sealed box is a valid dm body');
  assert.equal(body.keys.length, 2, 'the reader and the sender');
  assert.deepEqual(await openPayload(bob, body), payload);
  assert.deepEqual(await openPayload(alice, body), payload);
  assert.equal(await openPayload(carol, body), null);
  // The envelope names nobody.
  assert.deepEqual(Object.keys(body).sort(), ['ct', 'iv', 'keys']);
  assert.ok(!JSON.stringify(body).includes(bob.id));
});

test('a DM to yourself is sealed once', async () => {
  const me = await createIdentity();
  const payload = payloadOf({ from: me.id, to: me.id, text: 'a note' });
  const body = await sealPayload({ recipientEnc: me.encryptionPublicKey, ownEnc: me.encryptionPublicKey, payload });
  assert.equal(body.keys.length, 1);
  assert.deepEqual(await openPayload(me, body), payload);
});

test('two sealed boxes of the same text share nothing an observer could match', async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const payload = payloadOf({ from: alice.id, to: bob.id, text: 'the same words' });
  const first = await sealPayload({ recipientEnc: bob.encryptionPublicKey, ownEnc: alice.encryptionPublicKey, payload });
  const second = await sealPayload({ recipientEnc: bob.encryptionPublicKey, ownEnc: alice.encryptionPublicKey, payload });
  assert.notEqual(first.ct, second.ct);
  assert.notEqual(first.keys[0].epk, second.keys[0].epk);
  assert.equal(first.ct.length, second.ct.length, 'padding makes the length a bucket, not the text');
});

test('a message is only from the identity whose log it sits in', async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const mallory = await createIdentity();
  const payload = payloadOf({ from: alice.id, to: bob.id, text: 'hello' });
  const body = await sealPayload({ recipientEnc: bob.encryptionPublicKey, ownEnc: alice.encryptionPublicKey, payload });

  const personOf = (author) => author;
  const real = { id: 'x'.repeat(43), msg: { type: 'dm', author: alice.id, ts: 1, body }, receivedAt: 1 };
  assert.equal((await readMessage({ identity: bob, entry: real, personOf })).partner, alice.id);

  // Mallory copies Alice's ciphertext into her own log: it still opens for
  // Bob, but `from` no longer matches the log, so it is not a message.
  const stolen = { id: 'y'.repeat(43), msg: { type: 'dm', author: mallory.id, ts: 1, body }, receivedAt: 1 };
  assert.equal(await readMessage({ identity: bob, entry: stolen, personOf }), null);
});

test('a DM addressed to someone else is not read even if it opens', async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const carol = await createIdentity();
  // Alice seals to Carol but, by mistake or design, wraps Bob's key in as well.
  const payload = payloadOf({ from: alice.id, to: carol.id, text: 'for Carol' });
  const body = await sealPayload({ recipientEnc: bob.encryptionPublicKey, ownEnc: alice.encryptionPublicKey, payload });
  const entry = { id: 'x'.repeat(43), msg: { type: 'dm', author: alice.id, ts: 1, body }, receivedAt: 1 };
  assert.equal(await readMessage({ identity: bob, entry, personOf: (a) => a }), null);
});

test('a hostile payload is dropped rather than shown', async () => {
  const alice = await createIdentity();
  const bob = await createIdentity();
  const { seal } = await import('../src/core/crypto.js');
  const junk = await seal([bob.encryptionPublicKey], pad(new TextEncoder().encode('{"v":1,"from":"nope"}')));
  assert.equal(await openPayload(bob, junk), null);
  const notJson = await seal([bob.encryptionPublicKey], pad(new TextEncoder().encode('not json at all')));
  assert.equal(await openPayload(bob, notJson), null);
  const tampered = await seal([bob.encryptionPublicKey], plaintextOf(payloadOf({ from: alice.id, to: bob.id, text: 'hi' })));
  assert.equal(await openPayload(bob, { ...tampered, ct: tampered.ct.slice(0, -4) + 'AAAA' }), null);
});

// ---------------------------------------------------------------- attachments

test('an attachment travels as ciphertext, addressed by the hash of that ciphertext', async () => {
  const bytes = new Uint8Array(900).map((_, i) => (i * 7) & 0xff);
  const prepared = { display: { bytes, type: 'image/webp', width: 800, height: 600 }, thumb: 'A'.repeat(40) };
  const { entry, blobs } = await encryptImage(prepared, 'a description');

  assert.equal(blobs.length, 1);
  assert.equal(entry.hash, blobs[0].hash);
  assert.equal(entry.bytes, blobs[0].bytes.length);
  assert.ok(entry.bytes > bytes.length, 'the nonce and the tag are in the blob');
  assert.equal(entry.alt, 'a description');
  const { hashB64url } = await import('../src/core/crypto.js');
  assert.equal(entry.hash, await hashB64url(blobs[0].bytes), 'the address is the hash of what peers hold');
  assert.notEqual(entry.hash, await hashB64url(bytes), 'and not of the picture');
  assert.deepEqual(await decryptImage(entry, blobs[0].bytes), bytes);

  // The same picture sent twice is two different blobs: nothing links them.
  const again = await encryptImage(prepared);
  assert.notEqual(again.entry.hash, entry.hash);
  assert.equal(again.entry.alt, undefined);
});

test('a zoom version gets a key of its own', async () => {
  const prepared = {
    display: { bytes: new Uint8Array(100).fill(1), type: 'image/webp', width: 1280, height: 960 },
    zoom: { bytes: new Uint8Array(400).fill(2), type: 'image/webp', width: 2560, height: 1920 },
    thumb: 'A'.repeat(40),
  };
  const { entry, blobs } = await encryptImage(prepared);
  assert.equal(blobs.length, 2);
  assert.notEqual(entry.key, entry.zoom.key);
  assert.deepEqual(versionsOf(entry).map((v) => v.hash), [entry.hash, entry.zoom.hash]);
  assert.deepEqual(await decryptImage(entry.zoom, blobs[1].bytes), prepared.zoom.bytes);
});

test('a wrong key does not quietly produce wrong pixels', async () => {
  const prepared = { display: { bytes: new Uint8Array(64).fill(3), type: 'image/webp', width: 10, height: 10 }, thumb: 'A'.repeat(40) };
  const { entry, blobs } = await encryptImage(prepared);
  const other = await encryptImage(prepared);
  await assert.rejects(() => decryptImage({ key: other.entry.key }, blobs[0].bytes));
});

// ---------------------------------------------------------------- the service

test('a message sent reaches the other side, and both see one conversation', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice); // Alice needs Bob's profile for his key
  await deliver(alice, bob);

  await alice.chats.send(bob.identity.id, { text: 'are you there?' });
  const sent = alice.chats.conversation(bob.identity.id);
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0].text, 'are you there?');
  assert.equal(sent.messages[0].outgoing, true);
  assert.equal(sent.unread, 0, 'your own message is not unread');

  await deliver(alice, bob);
  await settle(() => bob.chats.conversation(alice.identity.id).messages.length === 1, "Bob's copy");
  const got = bob.chats.conversation(alice.identity.id);
  assert.equal(got.messages[0].text, 'are you there?');
  assert.equal(got.messages[0].outgoing, false);
  assert.equal(got.unread, 1);
  assert.equal(got.state, 'request', 'a first message from a stranger is a request');

  // And back.
  await bob.chats.send(alice.identity.id, { text: 'I am' });
  assert.equal(bob.chats.conversation(alice.identity.id).state, 'open', 'answering accepts it');
  await deliver(bob, alice);
  await settle(() => alice.chats.conversation(bob.identity.id).messages.length === 2, "Alice's copy");
  const thread = alice.chats.conversation(bob.identity.id);
  assert.deepEqual(thread.messages.map((m) => m.text), ['are you there?', 'I am']);
  assert.deepEqual(thread.messages.map((m) => m.outgoing), [true, false]);
});

test('a stranger in the middle sees ciphertext and nothing else', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  const relay = await createPerson('Relay');
  await deliver(bob, alice);
  await alice.chats.send(bob.identity.id, { text: 'private' });

  await deliver(alice, relay);
  await settle(() => !relay.chats.scanning, 'the relay to finish scanning');
  assert.equal(relay.chats.snapshot().conversations.length, 0, 'nothing to show');
  const dm = relay.store.entries(alice.identity.author).find((e) => e.msg.type === 'dm');
  assert.ok(dm, 'it does hold the message');
  assert.ok(!JSON.stringify(dm.msg).includes('private'));
  assert.ok(!JSON.stringify(dm.msg).includes(bob.identity.id), 'and cannot tell who it is for');
});

test('unread counts, and reading clears them', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  await deliver(alice, bob);
  await alice.chats.send(bob.identity.id, { text: 'one' });
  await alice.chats.send(bob.identity.id, { text: 'two' });
  await deliver(alice, bob);
  await settle(() => bob.chats.conversation(alice.identity.id).messages.length === 2, 'two messages');

  bob.chats.accept(alice.identity.id);
  assert.equal(bob.chats.snapshot().unreadTotal, 2);
  bob.chats.markRead(alice.identity.id);
  assert.equal(bob.chats.snapshot().unreadTotal, 0);

  await alice.chats.send(bob.identity.id, { text: 'three' });
  await deliver(alice, bob);
  await settle(() => bob.chats.snapshot().unreadTotal === 1, 'a new message to be unread');
});

test('requests stay out of the way, and declining says nothing to the sender', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  await alice.chats.send(bob.identity.id, { text: 'hello?' });
  await deliver(alice, bob);
  await settle(() => bob.chats.snapshot().conversations.length === 1, 'the request');

  assert.equal(bob.chats.snapshot().requests.length, 1);
  assert.equal(bob.chats.snapshot().open.length, 0);
  assert.equal(bob.chats.snapshot().unreadTotal, 0, 'a request does not count as unread');

  const before = bob.store.latest(bob.identity.author).seq;
  bob.chats.decline(alice.identity.id);
  assert.equal(bob.store.latest(bob.identity.author).seq, before, 'nothing was published');
  assert.equal(bob.chats.snapshot().requests.length, 0);
  assert.equal(bob.chats.conversation(alice.identity.id).state, 'declined');
  assert.ok(!bob.chats.partners().has(alice.identity.id), 'and we stop asking peers for their log');

  bob.chats.accept(alice.identity.id);
  assert.equal(bob.chats.conversation(alice.identity.id).state, 'open');
});

test('someone you follow is never a request', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  await bob.store.publish(bob.identity, 'follow', { target: alice.identity.id, following: true });
  await alice.chats.send(bob.identity.id, { text: 'hi' });
  await deliver(alice, bob);
  await settle(() => bob.chats.snapshot().conversations.length === 1, 'the conversation');
  assert.equal(bob.chats.conversation(alice.identity.id).state, 'open');
});

test('writing to someone who has published no key is refused, with a reason', async () => {
  const alice = await createPerson('Alice');
  const stranger = await createIdentity();
  assert.equal(encKeyOf(alice.store, stranger.id), null);
  assert.equal(alice.chats.canWriteTo(stranger.id), false);
  await assert.rejects(() => alice.chats.send(stranger.id, { text: 'hello' }), (err) => {
    assert.ok(err instanceof ChatError);
    assert.equal(err.code, 'chat.noKey');
    return true;
  });
  await assert.rejects(() => alice.chats.send('not-an-id', { text: 'hello' }), { code: 'chat.badPartner' });
});

test('a message too long to seal is refused before anything is published', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  const before = alice.store.latest(alice.identity.author).seq;
  // Four attachments with the longest placeholders and descriptions, plus the
  // longest text, do not fit in one sealed box.
  const image = (n) => ({
    entry: {
      hash: String(n).repeat(43),
      key: 'k'.repeat(43),
      type: 'image/webp',
      width: 1280,
      height: 960,
      bytes: 5000,
      thumb: 'A'.repeat(CHAT_LIMITS.thumbLength),
      alt: 'd'.repeat(CHAT_LIMITS.altLength),
    },
    blobs: [],
  });
  await assert.rejects(
    () => alice.chats.send(bob.identity.id, { text: 'x'.repeat(CHAT_LIMITS.textLength), images: [1, 2, 3, 4].map(image) }),
    { code: 'chat.tooLong' },
  );
  await assert.rejects(() => alice.chats.send(bob.identity.id, { text: '   ' }), { code: 'chat.empty' });
  assert.equal(alice.store.latest(alice.identity.author).seq, before, 'the log did not grow');
});

test('the longest message that can be sealed still fits a log message', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  // The largest padding bucket is as much as a sealed box may hold, so a
  // payload that fills it is the worst case for the 16 KB a message may take
  // (feed.js MAX_MESSAGE_BYTES). The two have to agree, or the longest
  // messages would be refused by the store after being sealed.
  const payload = payloadOf({ from: alice.identity.id, to: bob.identity.id, text: 'x'.repeat(CHAT_LIMITS.textLength) });
  assert.equal(plaintextOf(payload).length, MAX_PAYLOAD_BYTES, 'the longest text fills the largest bucket');
  const entry = await alice.chats.send(bob.identity.id, { text: 'x'.repeat(CHAT_LIMITS.textLength) });
  assert.equal(entry.msg.body.ct.length, LIMITS.sealedCiphertextLength, 'exactly as much ciphertext as a dm body allows');
  assert.ok(isValidBody('dm', entry.msg.body));
  await deliver(alice, bob);
  await settle(() => bob.chats.conversation(alice.identity.id).messages.length === 1, 'the longest message');
  assert.equal(bob.chats.conversation(alice.identity.id).messages[0].text.length, CHAT_LIMITS.textLength);
});

test('an attachment is stored before the message that names it, and kept', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  const bytes = new Uint8Array(2000).map((_, i) => i & 0xff);
  const image = await encryptImage({ display: { bytes, type: 'image/webp', width: 400, height: 300 }, thumb: 'A'.repeat(40) }, 'a cat');
  await alice.chats.send(bob.identity.id, { text: 'look', images: [image] });

  assert.ok(alice.blobs.has(image.entry.hash), 'the ciphertext is here');
  const ref = alice.chats.blobRef(image.entry.hash);
  assert.deepEqual(ref, { bytes: image.entry.bytes, author: alice.identity.author, keep: true });
  assert.equal(alice.chats.blobRef('z'.repeat(43)), null);

  await deliver(alice, bob);
  await settle(() => bob.chats.conversation(alice.identity.id).messages.length === 1, "Bob's copy");
  const got = bob.chats.conversation(alice.identity.id).messages[0];
  assert.equal(got.images.length, 1);
  assert.equal(got.images[0].alt, 'a cat');
  // Bob can fetch it from any peer that holds it and read it with the key.
  assert.ok(await bob.blobs.put(got.images[0].hash, (await alice.blobs.get(got.images[0].hash))));
  assert.deepEqual(await decryptImage(got.images[0], await bob.blobs.get(got.images[0].hash)), bytes);
  assert.deepEqual(bob.chats.blobRef(got.images[0].hash), {
    bytes: got.images[0].bytes,
    author: alice.identity.author,
    keep: true,
  });
});

test('a DM from a linked device counts as its person, even when it arrives first', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  const { identity: phone, link } = await createDevice(alice.identity, 'Phone');

  // The phone writes a DM in its own log; Bob gets that log before the
  // `device` message that says whose it is.
  await alice.store.publish(phone, 'dm', await (async () => {
    const payload = payloadOf({ from: alice.identity.id, to: bob.identity.id, text: 'from my phone' });
    return sealPayload({ recipientEnc: bob.identity.encryptionPublicKey, ownEnc: alice.identity.encryptionPublicKey, payload });
  })());
  await bob.store.ingestMany(alice.store.entries(phone.author).map((e) => e.msg));
  await settle(() => !bob.chats.scanning, 'the scan');
  assert.equal(bob.chats.snapshot().conversations.length, 0, 'held back: whose log is it?');

  // Now the link arrives.
  await alice.store.publish(alice.identity, 'device', link);
  await deliver(alice, bob);
  await settle(() => bob.chats.snapshot().conversations.length === 1, 'the message to be attributed');
  const conversation = bob.chats.conversation(alice.identity.id);
  assert.equal(conversation.messages[0].text, 'from my phone');
  assert.equal(conversation.messages[0].author, phone.author, 'the log it came from');
  assert.equal(conversation.partner, alice.identity.id, 'the person it is from');
});

test('what was opened once is not opened again, and survives a restart', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  await alice.chats.send(bob.identity.id, { text: 'remember this' });
  await deliver(alice, bob);
  await settle(() => bob.chats.conversation(alice.identity.id).messages.length === 1, 'the message');
  bob.chats.markRead(alice.identity.id);
  bob.chats.accept(alice.identity.id);
  bob.chats.stop();

  // A second service over the same storage: the history, the read mark and the
  // state are there, and no sealed box is opened to get them.
  const { open } = await import('../src/core/crypto.js');
  let opens = 0;
  const identity = { ...bob.identity, encryptionKey: bob.identity.encryptionKey };
  const spied = new Chats({
    backend: bob.backend,
    store: bob.store,
    blobs: bob.blobs,
    identity: new Proxy(identity, {
      get(target, key) {
        if (key === 'encryptionKey') opens++;
        return target[key];
      },
    }),
  });
  await spied.open();
  assert.equal(opens, 0, 'no trial decryption on a restart');
  const conversation = spied.conversation(alice.identity.id);
  assert.equal(conversation.messages.length, 1);
  assert.equal(conversation.messages[0].text, 'remember this');
  assert.equal(conversation.unread, 0);
  assert.equal(conversation.state, 'open');
  spied.stop();
});

test('a conversation can be removed from this device, and is not opened again', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  await deliver(bob, alice);
  await alice.chats.send(bob.identity.id, { text: 'forget me' });
  await deliver(alice, bob);
  await settle(() => bob.chats.conversation(alice.identity.id).messages.length === 1, 'the message');

  await bob.chats.forget(alice.identity.id);
  assert.equal(bob.chats.snapshot().conversations.length, 0);
  bob.chats.stop();

  const again = await new Chats({ backend: bob.backend, store: bob.store, blobs: bob.blobs, identity: bob.identity }).open();
  assert.equal(again.snapshot().conversations.length, 0, 'the scan has passed it');
  // And the sealed message is still in Alice's log, as an append-only log must be.
  assert.ok(bob.store.entries(alice.identity.author).some((e) => e.msg.type === 'dm'));
  again.stop();
});

test('the people we talk to are the logs to keep asking peers for', async () => {
  const alice = await createPerson('Alice');
  const bob = await createPerson('Bob');
  const carol = await createPerson('Carol');
  await deliver(bob, alice);
  await deliver(carol, alice);
  assert.equal(alice.chats.partners().size, 0);
  await alice.chats.send(bob.identity.id, { text: 'hi Bob' });
  await alice.chats.send(carol.identity.id, { text: 'hi Carol' });
  assert.deepEqual([...alice.chats.partners()].sort(), [bob.identity.id, carol.identity.id].sort());
});
