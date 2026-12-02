// Browser tests for real WebRTC connections, tab signaling and invite codes.
// No STUN servers: everything connects over host candidates on this machine,
// so the tests work offline.

import { test, assert, assertEqual, until } from './harness.js';
import { randomId } from '../../src/core/encoding.js';
import { createIdentity } from '../../src/core/identity.js';
import { MemoryBackend } from '../../src/core/memory-backend.js';
import { Store } from '../../src/core/store.js';
import { Peer } from '../../src/net/peer.js';
import { Swarm } from '../../src/net/swarm.js';
import { Network } from '../../src/net/network.js';

const ICE = [];

async function connectPeers() {
  const a = new Peer({ initiator: true, iceServers: ICE });
  const b = new Peer({ initiator: false, iceServers: ICE });
  const answer = await b.acceptOffer(await a.createOffer());
  assert(await a.acceptAnswer(answer), 'answer applied');
  await until(() => a.isOpen && b.isOpen, { message: 'data channel open' });
  return [a, b];
}

async function createNode(namespace) {
  const identity = await createIdentity();
  const store = new Store(new MemoryBackend());
  await store.open();
  const swarm = new Swarm(store, identity);
  const network = new Network({ swarm, iceServers: ICE, namespace });
  return { identity, store, swarm, network };
}

function shutdown(...nodes) {
  for (const node of nodes) {
    node.network.stop();
    node.swarm.close();
  }
}

test('Peer: two peers connect and exchange messages', async () => {
  const [a, b] = await connectPeers();
  const received = [];
  b.on('message', (m) => received.push(m));
  a.send('one');
  a.send('two');
  await until(() => received.length === 2, { message: 'messages' });
  assertEqual(received, ['one', 'two'], 'order');
  a.close();
  b.close();
});

test('Peer: queued data drains in order under backpressure', async () => {
  const [a, b] = await connectPeers();
  const chunk = 'x'.repeat(60 * 1024);
  const count = 100; // ~6 MB, well above the 1 MB send buffer limit
  let received = 0;
  let inOrder = true;
  b.on('message', (m) => {
    if (!m.startsWith(`${received}:`)) inOrder = false;
    received++;
  });
  for (let i = 0; i < count; i++) a.send(`${i}:${chunk}`);
  await until(() => received === count, { message: 'all chunks', timeout: 20_000 });
  assert(inOrder, 'chunks arrived in order');
  a.close();
  b.close();
});

test('Peer: closing one side closes the other', async () => {
  const [a, b] = await connectPeers();
  let closed = false;
  b.on('close', () => (closed = true));
  a.close();
  assertEqual(a.state, 'closed', 'closer state');
  await until(() => closed, { message: 'remote close' });
});

test('Peer: a repeated or invalid answer does not break the connection', async () => {
  const a = new Peer({ initiator: true, iceServers: ICE });
  const b = new Peer({ initiator: false, iceServers: ICE });
  const answer = await b.acceptOffer(await a.createOffer());
  assert(await a.acceptAnswer(answer), 'first answer applied');
  assertEqual(await a.acceptAnswer(answer), false, 'second answer ignored');
  let threw = false;
  try {
    await a.acceptAnswer({ type: 'answer', sdp: 'garbage' });
  } catch {
    threw = true;
  }
  assert(threw, 'invalid answer rejected');
  await until(() => a.isOpen && b.isOpen, { message: 'still connects' });
  a.close();
  b.close();
});

test('Peer: an unanswered offer times out', async () => {
  const a = new Peer({ initiator: true, iceServers: ICE, connectTimeout: 300 });
  await a.createOffer();
  await until(() => a.state === 'closed', { message: 'timeout', timeout: 2000 });
});

test('Network: invite codes connect two nodes, which then sync', async () => {
  const [alice, bob] = await Promise.all([createNode(`test-${randomId(8)}`), createNode(`test-${randomId(8)}`)]);
  try {
    const post = await alice.store.publish(alice.identity, 'post', { text: 'hello over WebRTC' });
    const invite = await alice.network.createInvite();
    const reply = await bob.network.acceptInvite(invite.code);
    await invite.complete(reply.code);

    await until(() => bob.store.get(post.id), { message: 'initial sync' });
    const back = await bob.store.publish(bob.identity, 'post', { text: 'hi alice' });
    await until(() => alice.store.get(back.id), { message: 'live push back' });
    assertEqual(alice.swarm.peers()[0].source, 'manual', 'source label');
    assertEqual(alice.swarm.peers()[0].remote, bob.identity.id, 'remote identity');
  } finally {
    shutdown(alice, bob);
  }
});

test('Network: tabs discover each other over BroadcastChannel and sync', async () => {
  const namespace = `test-${randomId(8)}`;
  const nodes = await Promise.all([createNode(namespace), createNode(namespace), createNode(namespace)]);
  try {
    for (const node of nodes) node.network.enableLocal();
    // Every pair connects once: each node sees the other two.
    await until(() => nodes.every((n) => n.swarm.peers().filter((p) => p.remote).length === 2), {
      message: 'full mesh',
      timeout: 15_000,
    });
    const post = await nodes[0].store.publish(nodes[0].identity, 'post', { text: 'to all tabs' });
    await until(() => nodes.every((n) => n.store.get(post.id)), { message: 'delivery to all' });
    assertEqual(nodes[1].swarm.peers()[0].source, 'local', 'source label');
  } finally {
    shutdown(...nodes);
  }
});

test('Network: the connection limit is respected', async () => {
  const namespace = `test-${randomId(8)}`;
  const capped = await createNode(namespace);
  const others = await Promise.all([createNode(namespace), createNode(namespace), createNode(namespace)]);
  const limited = new Network({ swarm: capped.swarm, iceServers: ICE, namespace, maxPeers: 1 });
  try {
    limited.enableLocal();
    for (const node of others) node.network.enableLocal();
    await until(() => others.every((n) => n.swarm.peers().some((p) => p.remote)), { message: 'others connected', timeout: 15_000 });
    await new Promise((r) => setTimeout(r, 1000));
    assert(capped.swarm.size <= 1, `capped node has ${capped.swarm.size} connections`);
  } finally {
    limited.stop();
    shutdown(capped, ...others);
  }
});
