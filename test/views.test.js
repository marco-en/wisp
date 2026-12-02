import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { createIdentity } from '../src/core/identity.js';
import { createMessage } from '../src/core/feed.js';
import { buildViews, sortTime, shortId } from '../src/core/views.js';

async function setup() {
  const [alice, bob, carol] = await Promise.all([createIdentity(), createIdentity(), createIdentity()]);
  const store = new Store(new MemoryBackend());
  await store.open();
  const pub = (who, type, body, options) => store.publish(who, type, body, options);
  return { alice, bob, carol, store, pub };
}

test('latest profile wins and names are trimmed', async () => {
  const { alice, store, pub } = await setup();
  await pub(alice, 'profile', { name: 'Al', enc: alice.encryptionPublicKey });
  await pub(alice, 'profile', { name: '  Alice  ', bio: 'hi', enc: alice.encryptionPublicKey });
  const v = buildViews(store, alice.id);
  assert.equal(v.nameOf(alice.id), 'Alice');
  assert.equal(v.profiles.get(alice.id).bio, 'hi');
  assert.equal(v.nameOf('unknown'), null);
});

test('follows: latest value wins, followers are derived, self-follows ignored', async () => {
  const { alice, bob, carol, store, pub } = await setup();
  await pub(alice, 'follow', { target: bob.id, following: true });
  await pub(alice, 'follow', { target: carol.id, following: true });
  await pub(alice, 'follow', { target: carol.id, following: false });
  await pub(alice, 'follow', { target: alice.id, following: true });
  await pub(bob, 'follow', { target: carol.id, following: true });

  const v = buildViews(store, alice.id);
  assert.deepEqual([...v.following], [bob.id]);
  assert.ok(v.isFollowing(bob.id));
  assert.ok(!v.isFollowing(carol.id));
  assert.deepEqual([...v.followersOf(carol.id)], [bob.id]);
  assert.deepEqual([...v.followersOf(bob.id)], [alice.id]);
  assert.equal(v.followersOf(alice.id).size, 0);
  assert.ok(v.knownAuthors().has(carol.id), 'followed authors without a log are known');
});

test('likes: latest value per author wins', async () => {
  const { alice, bob, store, pub } = await setup();
  const post = await pub(alice, 'post', { text: 'hello' });
  await pub(bob, 'like', { target: post.id, value: true });
  await pub(alice, 'like', { target: post.id, value: true });
  await pub(alice, 'like', { target: post.id, value: false });
  const v = buildViews(store, alice.id);
  assert.deepEqual([...v.likesOf(post.id)], [bob.id]);
  assert.equal(v.likesOf('nothing').size, 0);
});

test('posts are newest first; home feed is me plus people I follow', async () => {
  const { alice, bob, carol, store, pub } = await setup();
  const now = Date.now();
  await pub(alice, 'post', { text: 'a1' }, { ts: now - 3000 });
  await pub(bob, 'post', { text: 'b1' }, { ts: now - 2000 });
  await pub(carol, 'post', { text: 'c1' }, { ts: now - 1000 });
  await pub(alice, 'follow', { target: bob.id, following: true });

  const v = buildViews(store, alice.id);
  assert.deepEqual(v.posts.map((e) => e.msg.body.text), ['c1', 'b1', 'a1']);
  assert.deepEqual(v.homeFeed().map((e) => e.msg.body.text), ['b1', 'a1']);
  assert.deepEqual(v.postsBy(carol.id).map((e) => e.msg.body.text), ['c1']);
  assert.equal(v.postCountOf(alice.id), 1);
});

test('a future-dated post sorts no later than when it was received', async () => {
  const { alice, bob } = await setup();
  const replica = new Store(new MemoryBackend());
  await replica.open();
  const future = await createMessage(alice, null, 'post', { text: 'from the future' }, { ts: Date.now() + 10 * 365 * 86400_000 });
  await replica.ingest(JSON.parse(JSON.stringify(future.msg)));
  await new Promise((r) => setTimeout(r, 5));
  await replica.publish(bob, 'post', { text: 'genuinely newer' });

  const v = buildViews(replica, bob.id);
  assert.deepEqual(v.posts.map((e) => e.msg.body.text), ['genuinely newer', 'from the future']);
  const entry = replica.get(future.id);
  assert.equal(sortTime(entry), entry.receivedAt);
});

test('shortId', () => {
  assert.equal(shortId('abcdefghijklmnop'), 'abcdefgh');
});
