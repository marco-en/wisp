// Browser tests for real WebRTC connections, tab signaling and invite codes.
// No STUN servers: everything connects over host candidates on this machine,
// so the tests work offline.

import { test, assert, assertEqual, until } from './harness.js';
import { randomId } from '../../src/core/encoding.js';
import { createIdentity } from '../../src/core/identity.js';
import { MemoryBackend } from '../../src/core/memory-backend.js';
import { Store } from '../../src/core/store.js';
import { Peer } from '../../src/net/peer.js';
import { haveFrames, parseStrandFrame } from '../../src/net/strand-frames.js';
import { Swarm } from '../../src/net/swarm.js';
import { Network } from '../../src/net/network.js';
import { BlobStore } from '../../src/core/blobs.js';
import { BlobExchange } from '../../src/net/blob-exchange.js';
import { Media } from '../../src/net/media.js';
import { makePostImage } from './images.js';

const ICE = [];

async function connectPeers() {
  const a = new Peer({ initiator: true, iceServers: ICE });
  const b = new Peer({ initiator: false, iceServers: ICE });
  const answer = await b.acceptOffer(await a.createOffer());
  assert(await a.acceptAnswer(answer), 'answer applied');
  await until(() => a.isOpen && b.isOpen, { message: 'data channel open' });
  return [a, b];
}

async function createNode(namespace, options = {}) {
  const identity = await createIdentity();
  const store = new Store(new MemoryBackend());
  await store.open();
  const swarm = new Swarm(store, identity);
  const network = new Network({ swarm, iceServers: ICE, namespace, ...options });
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

test('Peer: the blobs channel carries binary frames beside gossip', async () => {
  const [a, b] = await connectPeers();
  const blobs = [];
  const gossip = [];
  b.on('blob-message', (m) => blobs.push(m));
  b.on('message', (m) => gossip.push(m));
  const frame = new Uint8Array(16 * 1024).map((_, i) => i & 0xff);
  for (let i = 0; i < 64; i++) a.sendBlob(frame); // 1 MB of image chunks
  a.sendBlob('{"t":"bnone"}');
  a.send('gossip still flows');
  await until(() => gossip.length === 1, { message: 'gossip frame' });
  await until(() => blobs.length === 65, { message: 'all blob frames', timeout: 20_000 });
  assert(blobs[0] instanceof ArrayBuffer, 'binary frames arrive as ArrayBuffer');
  assertEqual(Array.from(new Uint8Array(blobs[63]).subarray(0, 4)), [0, 1, 2, 3], 'content');
  assertEqual(blobs[64], '{"t":"bnone"}', 'strings stay strings');
  assertEqual(a.blobBacklog, 0, 'nothing left to send');
  a.close();
  b.close();
});

test('Peer: the chat channel carries conversation frames beside gossip and blobs', async () => {
  const [a, b] = await connectPeers();
  const chat = [];
  const gossip = [];
  const blobs = [];
  b.on('chat-message', (m) => chat.push(m));
  b.on('message', (m) => gossip.push(m));
  b.on('blob-message', (m) => blobs.push(m));
  // What stage C will put here is an encrypted frame, so binary; a string
  // travels as a string, as on the blobs channel.
  const frame = new Uint8Array(1024).map((_, i) => (i * 7) & 0xff);
  a.sendChat(frame);
  a.sendChat(JSON.stringify(haveFrames([['A'.repeat(43), 3]])[0]));
  a.sendBlob('{"t":"bnone"}');
  a.send('gossip still flows');
  await until(() => chat.length === 2 && gossip.length === 1 && blobs.length === 1, { message: 'all three channels' });
  assert(chat[0] instanceof ArrayBuffer, 'binary frames arrive as ArrayBuffer');
  assertEqual(Array.from(new Uint8Array(chat[0]).subarray(0, 3)), [0, 7, 14], 'content');
  assertEqual(parseStrandFrame(chat[1]).t, 'chave', 'a chave frame round-trips');
  assertEqual(a.chatBacklog, 0, 'nothing left to send');
  a.close();
  b.close();
});

test('Images: a post with a zoom version syncs, and its blobs are fetched over WebRTC', async () => {
  const nodes = [];
  for (let i = 0; i < 2; i++) {
    const identity = await createIdentity();
    const backend = new MemoryBackend();
    const store = new Store(backend);
    await store.open();
    const blobs = await new BlobStore(backend).open();
    const swarm = new Swarm(store, identity, { blobs: true });
    const exchange = new BlobExchange({ swarm, blobs }).start();
    const media = new Media({ store, blobs, exchange, me: identity.id, prefetch: 'never' }).start();
    nodes.push({ identity, store, blobs, swarm, media });
  }
  const [author, reader] = nodes;
  const { image, blobs } = await makePostImage({ label: 'webrtc', zoom: true });
  for (const blob of blobs) await author.blobs.put(blob.hash, blob.bytes);
  const entry = await author.store.publish(author.identity, 'post', { images: [image] });

  const [a, b] = await connectPeers();
  author.swarm.add(a);
  reader.swarm.add(b);
  try {
    await until(() => reader.store.get(entry.id), { message: 'post synced' });
    reader.media.request(image.hash);
    reader.media.request(image.zoom.hash);
    await until(() => reader.blobs.has(image.hash) && reader.blobs.has(image.zoom.hash), { message: 'both versions fetched', timeout: 20_000 });
    assertEqual(Array.from(await reader.blobs.get(image.zoom.hash)), Array.from(blobs[1].bytes), 'zoom bytes');
  } finally {
    a.close();
    b.close();
    for (const node of nodes) node.swarm.close();
  }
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

// The runner passes ?tracker=ws://127.0.0.1:<port> (a mock WebTorrent tracker).
const trackerUrl = new URLSearchParams(location.search).get('tracker');

test('Network: two nodes find each other through a tracker and sync', async () => {
  if (!trackerUrl) throw new Error('no ?tracker= given (run with npm run test:browser)');
  const namespace = `test-${randomId(8)}`;
  const options = { trackers: [trackerUrl], trackerOptions: { minAnnounceInterval: 500 } };
  const nodes = await Promise.all([createNode(namespace, options), createNode(namespace, options)]);
  try {
    for (const node of nodes) node.network.enableInternet();
    await until(() => nodes.every((n) => n.network.trackerStatus()[0].state === 'open'), { message: 'tracker connected' });
    await until(() => nodes.every((n) => n.swarm.peers().some((p) => p.remote && p.source === 'internet')), {
      message: 'connected via tracker',
      timeout: 15_000,
    });
    const post = await nodes[0].store.publish(nodes[0].identity, 'post', { text: 'via tracker' });
    await until(() => nodes[1].store.get(post.id), { message: 'sync over tracker connection' });
    assertEqual(nodes[0].swarm.size, 1, 'exactly one connection (no glare duplicates)');

    nodes[0].network.disableInternet();
    assertEqual(nodes[0].network.internetEnabled, false, 'internet disabled');
    assertEqual(nodes[0].network.trackerStatus()[0].state, 'off', 'tracker status off');
    assertEqual(nodes[0].swarm.size, 1, 'existing connection kept');
  } finally {
    shutdown(...nodes);
  }
});

test("Network: an author's room connects their followers to them, without the global room", async () => {
  if (!trackerUrl) throw new Error('no ?tracker= given (run with npm run test:browser)');
  const namespace = `test-${randomId(8)}`;
  const options = { trackers: [trackerUrl], joinGlobal: false, trackerOptions: { minAnnounceInterval: 500 } };
  const [alice, bob, stranger] = await Promise.all([1, 2, 3].map(() => createNode(namespace, options)));
  try {
    const post = await alice.store.publish(alice.identity, 'post', { text: 'found through my room' });
    alice.network.joinRoom(alice.identity.id); // everyone is in their own room
    bob.network.joinRoom(alice.identity.id); // bob follows alice (as Rooms would do)…
    bob.swarm.setWanted([alice.identity.id]); // …and says so in his hello
    stranger.network.joinRoom(stranger.identity.id); // in no room bob or alice cares about
    for (const node of [alice, bob, stranger]) node.network.enableInternet();

    await until(() => bob.store.get(post.id), { message: "alice's post at bob", timeout: 15_000 });
    const [peer] = bob.swarm.peers();
    assertEqual(peer.remote, alice.identity.id, 'connected to alice');
    assertEqual(peer.topic, `author:${alice.identity.id}`, 'through her room');
    assertEqual(bob.network.rooms(), [{ author: alice.identity.id, holders: 1, others: 1 }], "bob's view of the room");
    assertEqual(alice.network.rooms()[0].holders, 1, 'bob counts as a follower in her own room');
    assertEqual(stranger.swarm.size, 0, 'the stranger met nobody');

    bob.network.leaveRoom(alice.identity.id);
    assertEqual(bob.network.rooms(), [], 'left');
    assertEqual(bob.swarm.size, 1, 'the connection stays');
  } finally {
    shutdown(alice, bob, stranger);
  }
});

test('Network: an unreachable tracker reports a closed state and retries', async () => {
  const namespace = `test-${randomId(8)}`;
  const node = await createNode(namespace, { trackers: ['ws://127.0.0.1:9'] });
  try {
    node.network.enableInternet();
    assertEqual(node.network.trackerStatus()[0].state, 'connecting', 'state right after enabling');
    await until(() => node.network.trackerStatus()[0].state === 'closed', { message: 'closed state' });
    assert(node.network.trackerStatus()[0].error, 'an error is reported');
  } finally {
    shutdown(node);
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
