import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until, sleep, createNode, connPair } from './helpers.js';
import { Rooms, followsOf } from '../src/net/rooms.js';
import { createIdentity } from '../src/core/identity.js';

/** Records joinRoom / leaveRoom calls like a Network would receive them. */
class FakeNetwork {
  joined = new Set();
  log = [];
  joinRoom(author) {
    if (this.joined.has(author)) return;
    this.joined.add(author);
    this.log.push(['join', author]);
  }
  leaveRoom(author) {
    if (!this.joined.delete(author)) return;
    this.log.push(['leave', author]);
  }
}

const ids = async (n) => Promise.all(Array.from({ length: n }, async () => (await createIdentity()).id));
const follow = (node, target, following = true, ts) =>
  node.store.publish(node.identity, 'follow', { target, following }, ts ? { ts } : undefined);

async function setup(options = {}) {
  const node = await createNode();
  const network = new FakeNetwork();
  const rooms = new Rooms({ network, swarm: node.swarm, store: node.store, me: node.identity.id, grace: 50, linger: 80, ...options });
  return { node, network, rooms, me: node.identity.id };
}

test('followsOf reads the latest follow state from our own log', async () => {
  const node = await createNode();
  const [a, b] = await ids(2);
  await follow(node, a);
  await follow(node, b);
  await follow(node, a, false);
  assert.deepEqual([...followsOf(node.store, node.identity.id).keys()], [b]);
});

test('joins our own room and the rooms of followed authors', async () => {
  const { node, network, rooms, me } = await setup();
  rooms.start();
  assert.deepEqual([...network.joined], [me], 'own room right away');
  const [a] = await ids(1);
  await follow(node, a);
  await until(() => network.joined.has(a), { message: 'room of the followed author' });
  assert.equal(rooms.reason(me), 'own');
  assert.equal(rooms.reason(a), 'follow');
  rooms.stop();
});

test('the budget keeps the most recently active authors', async () => {
  const { node, network, rooms, me } = await setup({ budget: 3 });
  const [old, mid, recent] = await ids(3);
  await follow(node, old, true, 1_000);
  await follow(node, mid, true, 2_000);
  await follow(node, recent, true, 3_000);
  rooms.start();
  assert.deepEqual(new Set(network.joined), new Set([me, recent, mid]));
  rooms.stop();
});

test('the viewed profile gets a room, kept for a while after leaving it', async () => {
  const { network, rooms, me } = await setup({ budget: 2 });
  const [stranger] = await ids(1);
  rooms.start();
  rooms.view(stranger);
  assert.deepEqual(new Set(network.joined), new Set([me, stranger]));
  assert.equal(rooms.reason(stranger), 'viewing');
  rooms.view(null);
  assert.equal(rooms.reason(stranger), 'recent', 'lingers after leaving the profile');
  assert(network.joined.has(stranger));
  await until(() => rooms.reason(stranger) === 'leaving', { message: 'linger expired', timeout: 1000 });
  assert(network.joined.has(stranger), 'still joined during the grace period');
  await until(() => !network.joined.has(stranger), { message: 'left after grace', timeout: 1000 });
  rooms.stop();
});

test('unfollowing leaves after a grace period; refollowing in time cancels it', async () => {
  const { node, network, rooms } = await setup({ grace: 150 });
  const [a] = await ids(1);
  rooms.start();
  await follow(node, a);
  await until(() => network.joined.has(a), { message: 'joined' });
  await follow(node, a, false);
  await until(() => rooms.reason(a) === 'leaving', { message: 'leaving' });
  await follow(node, a);
  await until(() => rooms.reason(a) === 'follow', { message: 'followed again' });
  await sleep(250);
  assert(network.joined.has(a), 'never left');
  assert.equal(network.log.filter(([op, who]) => op === 'leave' && who === a).length, 0);

  await follow(node, a, false);
  await until(() => !network.joined.has(a), { message: 'left', timeout: 1000 });
  rooms.stop();
});

test('disabling leaves every room at once; enabling joins them again', async () => {
  const { node, network, rooms, me } = await setup();
  const [a] = await ids(1);
  await follow(node, a);
  rooms.start();
  assert.equal(network.joined.size, 2);
  rooms.setEnabled(false);
  assert.equal(network.joined.size, 0);
  assert.equal(rooms.reason(me), null);
  rooms.setEnabled(true);
  assert.deepEqual(new Set(network.joined), new Set([me, a]));
  rooms.stop();
});

test('followed and viewed authors are wanted by the swarm, even past the budget', async () => {
  const { node, rooms } = await setup({ budget: 1 });
  const [a, b] = await ids(2);
  await follow(node, a);
  rooms.start();
  rooms.view(b);
  const [mine, theirs] = connPair();
  node.swarm.add(theirs);
  const hello = theirs.sent.find((f) => f.t === 'hello');
  assert.equal(hello.have[a], 0);
  assert.equal(hello.have[b], 0);
  mine.close();
  rooms.stop();
});
