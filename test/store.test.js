import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { createIdentity, loadOrCreateIdentity } from '../src/core/identity.js';
import { createMessage } from '../src/core/feed.js';

async function openStore(backend = new MemoryBackend()) {
  const store = new Store(backend);
  await store.open();
  return store;
}

// Messages travel as JSON between peers; replicate that.
const wire = (entry) => JSON.parse(JSON.stringify(entry.msg));

async function publishPosts(store, identity, n) {
  const entries = [];
  for (let i = 1; i <= n; i++) entries.push(await store.publish(identity, 'post', { text: `post ${i}` }));
  return entries;
}

test('publish appends to the own log and links messages', async () => {
  const alice = await createIdentity();
  const store = await openStore();
  const events = [];
  store.on('message', (entry, meta) => events.push([entry.msg.seq, meta.local]));

  const [a, b] = await publishPosts(store, alice, 2);
  assert.equal(a.msg.seq, 1);
  assert.equal(b.msg.seq, 2);
  assert.equal(b.msg.prev, a.id);
  assert.deepEqual(store.latest(alice.id), { seq: 2, id: b.id });
  assert.deepEqual(store.clock(), { [alice.id]: 2 });
  assert.equal(store.get(a.id), a);
  assert.deepEqual(events, [[1, true], [2, true]]);
});

test('concurrent publishes never reuse a seq', async () => {
  const alice = await createIdentity();
  const store = await openStore();
  const entries = await Promise.all(Array.from({ length: 10 }, (_, i) => store.publish(alice, 'post', { text: `p${i}` })));
  assert.deepEqual(entries.map((e) => e.msg.seq).sort((x, y) => x - y), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const log = store.entries(alice.id);
  for (let i = 1; i < log.length; i++) assert.equal(log[i].msg.prev, log[i - 1].id);
});

test('ingest: added, then duplicate', async () => {
  const alice = await createIdentity();
  const source = await openStore();
  const [first] = await publishPosts(source, alice, 1);

  const replica = await openStore();
  const events = [];
  replica.on('message', (entry, meta) => events.push(meta.local));

  const added = await replica.ingest(wire(first));
  assert.equal(added.status, 'added');
  assert.equal(added.entry.id, first.id);
  assert.deepEqual(events, [false]);

  assert.equal((await replica.ingest(wire(first))).status, 'duplicate');
  assert.equal(replica.size, 1);
});

test('ingest reports a gap with the seq we hold', async () => {
  const alice = await createIdentity();
  const source = await openStore();
  const entries = await publishPosts(source, alice, 3);

  const replica = await openStore();
  assert.deepEqual(await replica.ingest(wire(entries[2])), { status: 'gap', author: alice.id, have: 0 });
  await replica.ingest(wire(entries[0]));
  assert.deepEqual(await replica.ingest(wire(entries[2])), { status: 'gap', author: alice.id, have: 1 });
  assert.equal(replica.size, 1);
});

test('ingestMany accepts messages in any order', async () => {
  const [alice, bob] = await Promise.all([createIdentity(), createIdentity()]);
  const source = await openStore();
  const all = [...(await publishPosts(source, alice, 5)), ...(await publishPosts(source, bob, 4))];

  const shuffled = all.map(wire).sort(() => Math.random() - 0.5);
  const replica = await openStore();
  const results = await replica.ingestMany(shuffled);
  assert.ok(results.every((r) => r.status === 'added'));
  assert.deepEqual(replica.clock(), source.clock());
});

test('a forked log is reported as a conflict and not stored', async () => {
  const alice = await createIdentity();
  const store = await openStore();
  const [original] = await publishPosts(store, alice, 1);

  // Same author, same seq, different content: e.g. the same identity on two devices.
  const fork = await createMessage(alice, null, 'post', { text: 'other device' });
  assert.equal((await store.ingest(wire(fork))).status, 'conflict');

  // seq 2 whose prev points at the fork rather than the message we hold.
  const forkChild = await createMessage(alice, { seq: 1, id: fork.id }, 'post', { text: 'child' });
  assert.equal((await store.ingest(wire(forkChild))).status, 'conflict');
  assert.deepEqual(store.latest(alice.id), { seq: 1, id: original.id });
});

test('invalid messages are rejected without changing state', async () => {
  const alice = await createIdentity();
  const source = await openStore();
  const [first] = await publishPosts(source, alice, 1);
  const replica = await openStore();

  const tampered = { ...wire(first), body: { text: 'tampered' } };
  const result = await replica.ingest(tampered);
  assert.equal(result.status, 'invalid');
  assert.equal(result.reason, 'bad signature');

  for (const junk of [null, 'x', 42, {}, { author: alice.id, seq: 'one' }]) {
    assert.equal((await replica.ingest(junk)).status, 'invalid');
  }
  assert.equal(replica.size, 0);
  assert.deepEqual(replica.clock(), {});
});

test('a failed write does not block later writes', async () => {
  const alice = await createIdentity();
  const store = await openStore();
  await assert.rejects(store.publish(alice, 'post', { text: '' }));
  const entry = await store.publish(alice, 'post', { text: 'ok' });
  assert.equal(entry.msg.seq, 1);
});

test('data survives reopening the store', async () => {
  const alice = await createIdentity();
  const backend = new MemoryBackend();
  const first = await openStore(backend);
  const entries = await publishPosts(first, alice, 3);

  const reopened = await openStore(backend);
  assert.deepEqual(reopened.clock(), { [alice.id]: 3 });
  assert.deepEqual(reopened.latest(alice.id), { seq: 3, id: entries[2].id });
  assert.deepEqual(reopened.entries(alice.id, 1).map((e) => e.msg.seq), [2, 3]);
  const next = await reopened.publish(alice, 'post', { text: 'after reopen' });
  assert.equal(next.msg.prev, entries[2].id);
});

test('entries() and authors()', async () => {
  const [alice, bob] = await Promise.all([createIdentity(), createIdentity()]);
  const store = await openStore();
  await publishPosts(store, alice, 3);
  await publishPosts(store, bob, 1);
  assert.deepEqual(store.authors().sort(), [alice.id, bob.id].sort());
  assert.deepEqual(store.entries(alice.id, 2).map((e) => e.msg.seq), [3]);
  assert.deepEqual(store.entries(alice.id, 99), []);
  assert.deepEqual(store.entries('unknown'), []);
});

test('loadOrCreateIdentity creates once, then reloads the same identity', async () => {
  const backend = new MemoryBackend();
  const created = await loadOrCreateIdentity(backend);
  const loaded = await loadOrCreateIdentity(backend);
  assert.equal(loaded.id, created.id);
  assert.equal(loaded.encryptionPublicKey, created.encryptionPublicKey);

  // The reloaded keys still sign messages that verify under the original id.
  const store = await openStore();
  const entry = await store.publish(loaded, 'post', { text: 'x' });
  assert.equal(entry.msg.author, created.id);
});
