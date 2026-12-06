// TrackerSignaling against the local mock tracker, with fake peers standing in
// for WebRTC (Node has WebSocket but no RTCPeerConnection).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { until, sleep } from './helpers.js';
import { Emitter } from '../src/core/emitter.js';
import { randomId } from '../src/core/encoding.js';
import { TrackerSignaling } from '../src/net/tracker-signaling.js';
import { startMockTracker } from '../scripts/lib/mock-tracker.js';

const tracker = await startMockTracker({ interval: 1 });
after(() => tracker.close());

const descriptions = new Map(); // sdp token -> FakePeer

/** Pretends to be a Peer: an offer/answer pair "connects" the two objects. */
class FakePeer extends Emitter {
  constructor({ initiator }) {
    super();
    this.initiator = initiator;
    this.state = 'connecting';
    this.remote = null;
    this.timer = setTimeout(() => this.state === 'connecting' && this.close(), 2000);
  }

  #describe(type) {
    const sdp = randomId(12);
    descriptions.set(sdp, this);
    return { type, sdp };
  }

  async createOffer() {
    return this.#describe('offer');
  }

  async acceptOffer(offer) {
    this.remote = descriptions.get(offer.sdp);
    if (!this.remote) throw new Error('unknown offer');
    return this.#describe('answer');
  }

  async acceptAnswer(answer) {
    const other = descriptions.get(answer.sdp);
    if (!other || other.remote !== this) throw new Error('unknown answer');
    this.remote = other;
    setTimeout(() => {
      if (this.state !== 'connecting' || other.state !== 'connecting') return this.close();
      for (const peer of [this, other]) {
        peer.state = 'open';
        peer.emit('open');
      }
    }, 5);
    return true;
  }

  close() {
    if (this.state === 'closed') return;
    this.state = 'closed';
    clearTimeout(this.timer);
    this.emit('close');
    this.remote?.close();
  }
}

/** A signaler with fake peers; `peers` collects every peer it hands out. */
function signaler(options = {}) {
  const peers = [];
  let created = 0;
  const sig = new TrackerSignaling({
    createPeer: ({ initiator }) => (created++, new FakePeer({ initiator })),
    trackers: [tracker.url],
    minAnnounceInterval: 100,
    ...options,
  });
  sig.on('peer', (peer, topic) => peers.push({ peer, topic }));
  return {
    sig,
    created: () => created,
    open: () => peers.filter(({ peer }) => peer.state === 'open').map(({ peer }) => peer),
  };
}

const namespace = () => `test-${randomId(8)}`;

test('two signalers connect exactly once, whichever id is smaller', async () => {
  for (let i = 0; i < 4; i++) {
    const ns = namespace();
    const [a, b] = [signaler({ namespace: ns }), signaler({ namespace: ns })];
    try {
      a.sig.join('global');
      b.sig.join('global');
      await until(() => a.open().length && b.open().length, { message: 'connected', timeout: 3000 });
      await sleep(400); // more announces and offers: no second connection may appear
      assert.equal(a.open().length, 1, `pair ${i}: one connection at a`);
      assert.equal(b.open().length, 1, `pair ${i}: one connection at b`);
      assert.equal(a.open()[0].remote, b.open()[0], 'the same connection on both sides');
    } finally {
      a.sig.stop();
      b.sig.stop();
    }
  }
});

test('four signalers form a full mesh with no duplicates', async () => {
  const ns = namespace();
  const nodes = Array.from({ length: 4 }, () => signaler({ namespace: ns }));
  try {
    for (const node of nodes) node.sig.join('global');
    await until(() => nodes.every((n) => n.open().length === 3), { message: 'full mesh', timeout: 5000 });
    await sleep(300);
    for (const node of nodes) {
      assert.equal(node.open().length, 3);
      assert.equal(new Set(node.open().map((p) => p.remote)).size, 3, 'three distinct remotes');
    }
  } finally {
    for (const node of nodes) node.sig.stop();
  }
});

test('a room nobody else is in makes no offers', async () => {
  const lonely = signaler({ namespace: namespace() });
  try {
    lonely.sig.join('author:x');
    await until(() => lonely.sig.occupancy('author:x') === 0, { message: 'room size reported' });
    await sleep(400);
    assert.equal(lonely.created(), 0, 'no RTCPeerConnection spent');
  } finally {
    lonely.sig.stop();
  }
});

test('a peer that needs nobody is still found by one that does, whatever the id order', async () => {
  for (const dialerIsLarger of [true, false]) {
    const ns = namespace();
    const idle = signaler({ namespace: ns, demand: () => 0 });
    const seeker = signaler({ namespace: ns, demand: () => 2 });
    const [small, large] = ['a'.repeat(20), 'b'.repeat(20)];
    seeker.sig.peerId = dialerIsLarger ? large : small;
    idle.sig.peerId = dialerIsLarger ? small : large;
    try {
      idle.sig.join('author:alice');
      await until(() => idle.sig.occupancy('author:alice') === 0, { message: 'idle announced' });
      seeker.sig.join('author:alice');
      await until(() => idle.open().length === 1 && seeker.open().length === 1, {
        message: `connected (dialer ${dialerIsLarger ? 'larger' : 'smaller'})`,
        timeout: 3000,
      });
      assert.equal(idle.created(), 1, 'the idle side only answered');
    } finally {
      idle.sig.stop();
      seeker.sig.stop();
    }
  }
});

test('a room that wants peers while full asks for room once others are there', async () => {
  const ns = namespace();
  const asked = [];
  const other = signaler({ namespace: ns, demand: () => 0 });
  const full = signaler({ namespace: ns, canConnect: () => false, makeRoom: (topic) => asked.push(topic) });
  try {
    other.sig.join('author:bob');
    full.sig.join('author:bob');
    await until(() => asked.length > 0, { message: 'makeRoom called' });
    assert.equal(asked[0], 'author:bob');
    assert.equal(full.created(), 0, 'no offers while full');
  } finally {
    other.sig.stop();
    full.sig.stop();
  }
});

test('a separate room connects two peers already connected elsewhere, once', async () => {
  const ns = namespace();
  const separate = (topic) => topic.startsWith('pair:');
  const demand = (topic) => (topic === 'global' ? 3 : 1);
  const [a, b] = [signaler({ namespace: ns, separate, demand }), signaler({ namespace: ns, separate, demand })];
  const inRoom = (node, topic) => node.open().filter((peer) => node.topicOf(peer) === topic);
  for (const node of [a, b]) {
    const topics = new Map();
    node.sig.on('peer', (peer, topic) => topics.set(peer, topic));
    node.topicOf = (peer) => topics.get(peer);
  }
  try {
    a.sig.join('global');
    b.sig.join('global');
    await until(() => a.open().length && b.open().length, { message: 'connected in the global room', timeout: 3000 });
    a.sig.join('author:x'); // an ordinary room: the existing connection is enough
    b.sig.join('author:x');
    a.sig.join('pair:abc');
    b.sig.join('pair:abc');
    await until(() => inRoom(a, 'pair:abc').length && inRoom(b, 'pair:abc').length, { message: 'connected in the pairing room', timeout: 3000 });
    await sleep(400);
    assert.equal(inRoom(a, 'pair:abc').length, 1, 'one pairing connection at a');
    assert.equal(inRoom(b, 'pair:abc').length, 1, 'one pairing connection at b');
    assert.equal(inRoom(a, 'author:x').length, 0, 'no second connection for an ordinary room');
    assert.equal(a.open().length, 2);
  } finally {
    a.sig.stop();
    b.sig.stop();
  }
});

test('setTrackers connects to new trackers and leaves removed ones, keeping peers', async () => {
  const second = await startMockTracker({ interval: 1 });
  const ns = namespace();
  const [a, b] = [signaler({ namespace: ns }), signaler({ namespace: ns })];
  const health = [];
  a.sig.on('health', (url, ok) => health.push({ url, ok }));
  const states = (node) => Object.fromEntries(node.sig.status().map((s) => [s.url, s.state]));
  try {
    a.sig.join('global');
    b.sig.join('global');
    await until(() => a.open().length === 1, { message: 'connected through the first tracker', timeout: 3000 });
    assert.deepEqual(health, [{ url: tracker.url, ok: true }]);

    a.sig.setTrackers([tracker.url, second.url]);
    await until(() => states(a)[second.url] === 'open', { message: 'second tracker open' });
    await until(() => health.some((h) => h.url === second.url && h.ok), { message: 'second tracker answered' });

    a.sig.setTrackers([second.url]);
    assert.deepEqual(Object.keys(states(a)), [second.url]);
    await sleep(300);
    assert.equal(a.open().length, 1, 'the connection made through a removed tracker stays');
  } finally {
    a.sig.stop();
    b.sig.stop();
    await second.close();
  }
});

test('a tracker that cannot be reached is reported unhealthy, and stop() reports nothing', async () => {
  const dead = 'ws://127.0.0.1:1';
  const node = signaler({ namespace: namespace(), trackers: [dead, tracker.url] });
  const health = [];
  node.sig.on('health', (url, ok) => health.push({ url, ok }));
  try {
    node.sig.join('global');
    await until(() => health.some((h) => h.url === dead && !h.ok), { message: 'dead tracker reported' });
    await until(() => health.some((h) => h.url === tracker.url && h.ok), { message: 'live tracker reported' });
  } finally {
    const before = health.length;
    node.sig.stop();
    await sleep(50);
    assert.equal(health.length, before, 'closing on purpose is not a failure');
  }
});
