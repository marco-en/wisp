import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { createIdentity } from '../src/core/identity.js';
import { linkDevices, messageCount } from '../src/core/devices.js';
import { buildViews, followsOf } from '../src/core/views.js';
import { createDevice } from './helpers.js';

async function setup() {
  const [alice, bob, carol] = await Promise.all([createIdentity(), createIdentity(), createIdentity()]);
  const store = new Store(new MemoryBackend());
  await store.open();
  const pub = (who, type, body, options) => store.publish(who, type, body, options);
  return { alice, bob, carol, store, pub };
}

test('a device identity writes its own log under its root id', async () => {
  const { alice } = await setup();
  const { identity: phone } = await createDevice(alice);
  assert.equal(phone.id, alice.id);
  assert.notEqual(phone.author, alice.id);
  assert.equal(phone.isRoot, false);
  assert.equal(alice.author, alice.id);
  assert.equal(alice.isRoot, true);
  assert.equal(phone.encryptionPublicKey, alice.encryptionPublicKey);
});

test('posts, follows and likes from a linked device count as the person', async () => {
  const { alice, bob, carol, store, pub } = await setup();
  const { identity: phone, link } = await createDevice(alice);
  await pub(alice, 'profile', { name: 'Alice', enc: alice.encryptionPublicKey });
  await pub(alice, 'device', link);
  const post = await pub(phone, 'post', { text: 'from my phone' });
  await pub(phone, 'follow', { target: bob.id, following: true });
  await pub(bob, 'like', { target: post.id, value: true });
  await pub(phone, 'like', { target: post.id, value: true });
  await pub(carol, 'follow', { target: phone.author, following: true }); // a device key is followed as its person

  const links = linkDevices(store);
  assert.equal(links.rootOf(phone.author), alice.id);
  assert.deepEqual(links.logsOf(alice.id), [alice.id, phone.author]);
  assert.deepEqual(links.devicesOf(alice.id).map((d) => [d.key, d.name, d.active]), [[phone.author, 'Phone', true]]);

  const v = buildViews(store, alice.id);
  assert.equal(v.authorOf(post), alice.id);
  assert.equal(v.nameOf(phone.author), 'Alice');
  assert.deepEqual(v.postsBy(alice.id).map((e) => e.msg.body.text), ['from my phone']);
  assert.equal(v.postCountOf(alice.id), 1);
  assert.deepEqual([...v.following], [bob.id]);
  assert.deepEqual([...v.likesOf(post.id)].sort(), [alice.id, bob.id].sort());
  assert.deepEqual([...v.followersOf(alice.id)], [carol.id]);
  assert.ok(!v.knownAuthors().has(phone.author), 'a linked device is not a person of its own');
  assert.deepEqual([...followsOf(store, alice.id).keys()], [bob.id]);
  assert.equal(messageCount(store, alice.id), 5);
});

test('the profile comes from the root log only', async () => {
  const { alice, store, pub } = await setup();
  const { identity: phone, link } = await createDevice(alice);
  await pub(alice, 'profile', { name: 'Alice', enc: alice.encryptionPublicKey });
  await pub(alice, 'device', link);
  await pub(phone, 'profile', { name: 'Not Alice', enc: alice.encryptionPublicKey });
  assert.equal(buildViews(store, alice.id).nameOf(alice.id), 'Alice');
});

test('follows: the latest wins across devices, by time', async () => {
  const { alice, bob, store, pub } = await setup();
  const { identity: phone, link } = await createDevice(alice);
  await pub(alice, 'device', link);
  const t = Date.now();
  await pub(phone, 'follow', { target: bob.id, following: true }, { ts: t + 1000 });
  await pub(alice, 'follow', { target: bob.id, following: false }, { ts: t + 2000 });
  assert.ok(!buildViews(store, alice.id).isFollowing(bob.id), 'unfollowed later, on the main device');
  await pub(phone, 'follow', { target: bob.id, following: true }, { ts: t + 3000 });
  assert.ok(buildViews(store, alice.id).isFollowing(bob.id), 'followed again, later, on the phone');
});

test('one log keeps its own order whatever its clock says', async () => {
  const { alice, bob, store, pub } = await setup();
  const t = Date.now();
  await pub(alice, 'follow', { target: bob.id, following: true }, { ts: t });
  await pub(alice, 'follow', { target: bob.id, following: false }, { ts: t - 60_000 }); // clock went back
  assert.ok(!buildViews(store, alice.id).isFollowing(bob.id));
});

test('a removed device counts up to upTo, and nothing after', async () => {
  const { alice, store, pub } = await setup();
  const { identity: phone, link } = await createDevice(alice);
  await pub(alice, 'device', link);
  await pub(phone, 'post', { text: 'kept' });
  await pub(alice, 'device', { key: phone.author, name: 'Phone', active: false, upTo: 1 });
  await pub(phone, 'post', { text: 'after removal' });

  const v = buildViews(store, alice.id);
  assert.deepEqual(v.postsBy(alice.id).map((e) => e.msg.body.text), ['kept']);
  assert.equal(linkDevices(store).devicesOf(alice.id)[0].active, false);
  assert.equal(linkDevices(store).rootOf(phone.author), alice.id, 'still known as hers');
});

test('a key never linked with a proof, or claimed by two people, belongs to nobody', async () => {
  const { alice, bob, store, pub } = await setup();
  const { identity: phone, link } = await createDevice(alice);
  // Removal alone (no proof was ever given): not linked.
  await pub(bob, 'device', { key: phone.author, name: 'Stolen', active: false, upTo: 5 });
  assert.equal(linkDevices(store).rootOf(phone.author), phone.author);

  // The device agreed to Alice; if it also agreed to Bob, neither gets it.
  await pub(alice, 'device', link);
  assert.equal(linkDevices(store).rootOf(phone.author), alice.id);
  const { link: toBob } = await createDevice(bob);
  // Re-use the phone's key for a second proof, to Bob.
  const { signDeviceClaim } = await import('../src/core/feed.js');
  await pub(bob, 'device', { ...toBob, key: phone.author, proof: await signDeviceClaim(phone.signingKey, bob.id) });
  assert.equal(linkDevices(store).rootOf(phone.author), phone.author);
});

test('a device log\'s own device messages do not count', async () => {
  const { alice, store, pub } = await setup();
  const { identity: phone, link } = await createDevice(alice);
  const { link: tablet } = await createDevice(alice, 'Tablet');
  await pub(alice, 'device', link);
  // The phone signs a claim for a third key as if it were a root: ignored.
  const { signDeviceClaim } = await import('../src/core/feed.js');
  const { generateSigningKeyPair, exportPublicKey } = await import('../src/core/crypto.js');
  const other = await generateSigningKeyPair();
  const key = await exportPublicKey(other.publicKey);
  await pub(phone, 'device', { key, name: 'X', active: true, proof: await signDeviceClaim(other.privateKey, phone.author) });
  assert.equal(linkDevices(store).rootOf(key), key);
  assert.equal(tablet.active, true);
});
