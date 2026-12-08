import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until, sleep, connPair, createNode, link, sameClock, FakeConn } from './helpers.js';
import { PROTOCOL_VERSION, Swarm } from '../src/net/swarm.js';
import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { createIdentity } from '../src/core/identity.js';
import { createMessage } from '../src/core/feed.js';

const post = (node, text) => node.store.publish(node.identity, 'post', { text });

async function postMany(node, n, text = 'post') {
  for (let i = 0; i < n; i++) await post(node, `${text} ${i}`);
}

/** A raw connection into a node's swarm, driven by the test. */
async function probe(node, { author, all = false, have = {}, session } = {}) {
  const [mine, theirs] = connPair();
  node.swarm.add(theirs);
  const id = author ?? (await createIdentity()).id;
  const send = (frame) => mine.send(JSON.stringify(frame));
  send({ t: 'hello', v: PROTOCOL_VERSION, author: id, all, have, ...(session !== undefined && { session }) });
  // received(t): frames of type t the node sent to us
  return { conn: mine, id, send, received: (t) => theirs.sent.filter((f) => f.t === t) };
}

test('two nodes exchange their logs on connect', async () => {
  const [a, b] = await Promise.all([createNode(), createNode()]);
  await postMany(a, 3, 'a');
  await postMany(b, 2, 'b');
  link(a, b);
  await until(() => sameClock(a, b) && a.store.size === 5, { message: 'sync' });
  assert.equal(b.store.latest(a.identity.id).seq, 3);
  assert.equal(a.store.latest(b.identity.id).seq, 2);
});

test('messages published after connecting are pushed live', async () => {
  const [a, b] = await Promise.all([createNode(), createNode()]);
  link(a, b);
  await until(() => a.swarm.peers()[0]?.remote === b.identity.id, { message: 'hello' });
  const entry = await post(a, 'live');
  await until(() => b.store.get(entry.id), { message: 'live push' });
});

test('messages hop across intermediate peers', async () => {
  const [a, b, c] = await Promise.all([createNode(), createNode(), createNode()]);
  await postMany(a, 2, 'before');
  link(a, b);
  link(b, c);
  await until(() => c.store.latest(a.identity.id)?.seq === 2, { message: 'initial sync via b' });

  const entry = await post(a, 'after');
  await until(() => c.store.get(entry.id), { message: 'live hop via b' });
  const back = await post(c, 'reply');
  await until(() => a.store.get(back.id), { message: 'hop back to a' });
});

test('a gap triggers a want and is repaired', async () => {
  const author = await createNode();
  await postMany(author, 5);
  const node = await createNode();
  const p = await probe(node);
  await until(() => node.swarm.peers()[0]?.remote === p.id, { message: 'hello' });

  // Deliver only seq 5: the node has nothing of this author yet.
  p.send({ t: 'msgs', msgs: [author.store.entries(author.identity.id, 4)[0].msg] });
  await until(() => p.received('want').length === 1, { message: 'want' });
  assert.deepEqual(p.received('want')[0].have, { [author.identity.id]: 0 });

  // Answer the want: the whole log now fits.
  p.send({ t: 'msgs', msgs: author.store.entries(author.identity.id).map((e) => e.msg) });
  await until(() => node.store.latest(author.identity.id)?.seq === 5, { message: 'repair' });
});

test('repeated gaps for the same position are throttled', async () => {
  const author = await createNode();
  await postMany(author, 5);
  const node = await createNode();
  const p = await probe(node);
  await until(() => node.swarm.size === 1 && node.swarm.peers()[0].remote, { message: 'hello' });
  const [m4, m5] = author.store.entries(author.identity.id, 3).map((e) => e.msg);
  p.send({ t: 'msgs', msgs: [m4] });
  p.send({ t: 'msgs', msgs: [m5] });
  p.send({ t: 'msgs', msgs: [m4, m5] });
  await sleep(50);
  assert.equal(p.received('want').length, 1);
});

test('answers want frames with what follows', async () => {
  const node = await createNode();
  await postMany(node, 4);
  const p = await probe(node, { have: { [node.identity.id]: 4 } });
  await sleep(20);
  const before = p.received('msgs').length;
  p.send({ t: 'want', have: { [node.identity.id]: 2 } });
  await until(() => p.received('msgs').length > before, { message: 'msgs reply' });
  assert.deepEqual(p.received('msgs').at(-1).msgs.map((m) => m.seq), [3, 4]);
});

test('hello with all=false gets only the listed logs', async () => {
  const [a, other] = await Promise.all([createNode(), createNode()]);
  await postMany(a, 2);
  await postMany(other, 2);
  link(a, other);
  await until(() => sameClock(a, other));

  const p = await probe(a, { all: false, have: { [other.identity.id]: 1 } });
  await until(() => p.received('msgs').length > 0, { message: 'msgs' });
  await sleep(20);
  const sent = p.received('msgs').flatMap((f) => f.msgs);
  assert.deepEqual(sent.map((m) => [m.author, m.seq]), [[other.identity.id, 2]]);
});

test('invalid messages are not stored or forwarded, and are reported', async () => {
  const [node, witness] = await Promise.all([createNode(), createNode()]);
  link(node, witness);
  const rejected = [];
  node.swarm.on('rejected', (r) => rejected.push(r));
  const p = await probe(node);
  await until(() => node.swarm.peers().every((x) => x.remote), { message: 'hellos' });

  const author = await createIdentity();
  const { msg } = await createMessage(author, null, 'post', { text: 'real' });
  p.send({ t: 'msgs', msgs: [{ ...msg, body: { text: 'forged' } }] });
  await until(() => rejected.length === 1, { message: 'rejection' });
  assert.equal(rejected[0].status, 'invalid');
  assert.equal(rejected[0].remote, p.id);
  await sleep(20);
  assert.equal(node.store.size, 0);
  assert.equal(witness.store.size, 0);
});

test('large syncs are split into bounded frames', async () => {
  const [a, b] = await Promise.all([createNode(), createNode()]);
  await postMany(a, 60, 'x'.repeat(3000));
  const [ca] = link(a, b);
  await until(() => b.store.size === 60, { message: 'sync', timeout: 5000 });
  const frames = ca.sent.filter((f) => f.t === 'msgs');
  assert.ok(frames.length >= 3, `expected several frames, got ${frames.length}`);
  for (const f of frames) assert.ok(JSON.stringify(f).length < 80 * 1024);
});

test('duplicate connections between two identities collapse to the same one', async () => {
  const [a, b] = await Promise.all([createNode(), createNode()]);
  const [a1, b1] = link(a, b); // a initiated
  const [b2, a2] = link(b, a); // b initiated
  await until(() => a.swarm.size === 1 && b.swarm.size === 1, { message: 'dedupe' });
  // The survivor is the connection initiated by the smaller id, on both sides.
  const aInitiated = a.identity.id < b.identity.id;
  assert.equal(a1.closed, !aInitiated);
  assert.equal(b1.closed, !aInitiated);
  assert.equal(b2.closed, aInitiated);
  assert.equal(a2.closed, aInitiated);
});

/** The same identity in another page load: a new store and swarm (so a new session). */
async function reload(node) {
  const store = new Store(new MemoryBackend());
  await store.open();
  return { identity: node.identity, store, swarm: new Swarm(store, node.identity) };
}

test("a new page load of an identity replaces its older connection, whichever side dials", async () => {
  for (const newcomerDials of [true, false]) {
    const [alice, bob] = await Promise.all([createNode(), createNode()]);
    const [, oldAtBob] = link(alice, bob);
    await until(() => bob.swarm.peers()[0]?.remote === alice.identity.id, { message: 'first hello' });
    // Alice's tab vanishes without closing anything: her old connection stays
    // open at bob's end. Then she comes back in a new page load.
    const alice2 = await reload(alice);
    const [, newAtBob] = newcomerDials ? link(alice2, bob) : link(bob, alice2).reverse();
    await until(() => oldAtBob.closed, { message: 'old connection closed' });
    assert.equal(newAtBob.closed, false);
    assert.equal(bob.swarm.size, 1);
    const entry = await post(alice2, 'back');
    await until(() => bob.store.get(entry.id), { message: 'gossip over the new connection' });
  }
});

test('duplicate connections: same session or no session keeps the first, a different session the newcomer', async () => {
  const cases = [
    { first: 'sessionAAAA', second: 'sessionAAAA', closed: 'second' }, // one page load dialed twice
    { first: 'sessionAAAA', second: 'sessionBBBB', closed: 'first' }, // a new page load
    { first: undefined, second: 'sessionBBBB', closed: 'second' }, // a peer too old to send one
    { first: 'sessionAAAA', second: undefined, closed: 'second' },
    { first: 'sessionAAAA', second: 'bad session!', closed: 'second' }, // malformed: as if absent
  ];
  for (const { first, second, closed } of cases) {
    const node = await createNode();
    const author = (await createIdentity()).id;
    const a = await probe(node, { author, session: first });
    await until(() => node.swarm.peers().some((p) => p.remote === author), { message: 'first hello' });
    const b = await probe(node, { author, session: second });
    const [gone, kept] = closed === 'first' ? [a, b] : [b, a];
    await until(() => gone.conn.closed, { message: `${closed} closed (${first} / ${second})` });
    await sleep(20);
    assert.equal(kept.conn.closed, false, `${first} / ${second}`);
    assert.equal(node.swarm.size, 1);
  }
});

test('connections to ourselves, wrong versions, junk and silence are closed', async () => {
  const node = await createNode({ helloTimeout: 50 });
  const self = await probe(node, { author: node.identity.id });
  await until(() => self.conn.closed, { message: 'self close' });

  const [mine, theirs] = connPair();
  node.swarm.add(theirs);
  mine.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION + 1, author: (await createIdentity()).id, have: {} }));
  await until(() => mine.closed, { message: 'version close' });

  const [silent, silentTheirs] = connPair();
  node.swarm.add(silentTheirs);
  silent.send('not json');
  silent.send(JSON.stringify(null));
  silent.send(JSON.stringify({ t: 'msgs', msgs: [] })); // before hello: ignored
  await until(() => silent.closed, { message: 'hello timeout' });
  assert.equal(node.swarm.size, 0);
});

test('peers() and the peers event track connections', async () => {
  const [a, b] = await Promise.all([createNode(), createNode()]);
  let events = 0;
  a.swarm.on('peers', () => events++);
  const [ca] = link(a, b);
  ca.source = 'manual';
  await until(() => a.swarm.peers()[0]?.remote === b.identity.id, { message: 'hello' });
  assert.equal(a.swarm.peers()[0].source, 'manual');
  assert.equal(a.swarm.peers()[0].initiator, true);
  ca.close();
  await until(() => a.swarm.size === 0 && b.swarm.size === 0, { message: 'close' });
  assert.ok(events >= 3); // add, hello, close
});

test('a closed swarm stops forwarding local messages', async () => {
  const [a, b] = await Promise.all([createNode(), createNode()]);
  link(a, b);
  await until(() => a.swarm.peers()[0]?.remote, { message: 'hello' });
  a.swarm.close();
  await until(() => b.swarm.size === 0);
  await post(a, 'after close');
  await sleep(20);
  assert.equal(b.store.size, 0);
});

test('FakeConn sanity: delivery is asynchronous and close propagates', async () => {
  const c = new FakeConn(true);
  assert.equal(c.closed, false);
  const [x, y] = connPair();
  let got = null;
  y.on('message', (d) => (got = d));
  x.send('"hi"');
  assert.equal(got, null);
  await until(() => got === '"hi"');
  x.close();
  assert.equal(y.closed, true);
});

// ------------------------------------------------------------ per-author rooms support

test('wanted authors are announced in hello with seq 0', async () => {
  const node = await createNode();
  const wanted = (await createIdentity()).id;
  node.swarm.setWanted([wanted, node.identity.id, 'not an id']);
  const [mine, theirs] = connPair();
  node.swarm.add(theirs);
  const hello = theirs.sent.find((f) => f.t === 'hello');
  assert.deepEqual(hello.have, { [wanted]: 0 }, 'only the valid, foreign id, at seq 0');
  mine.close();
});

test('newly wanted authors are requested from connected peers', async () => {
  const [author, relay, node] = await Promise.all([createNode(), createNode(), createNode()]);
  await postMany(author, 3);
  link(author, relay);
  await until(() => relay.store.latest(author.identity.id)?.seq === 3, { message: 'relay has the log' });
  author.swarm.close();

  const p = await probe(node);
  await until(() => node.swarm.peers()[0]?.remote, { message: 'probe identified' });
  node.swarm.setWanted([author.identity.id]);
  await until(() => p.received('want').length === 1, { message: 'want frame' });
  assert.deepEqual(p.received('want')[0].have, { [author.identity.id]: 0 });
  node.swarm.setWanted([author.identity.id]);
  await sleep(20);
  assert.equal(p.received('want').length, 1, 'no repeat for an author already wanted');
});

test('holders() counts peers that hold an author, and followers for our own log', async () => {
  const [me, author] = await Promise.all([createNode(), createNode()]);
  await postMany(author, 2);
  const holder = await probe(me, { have: { [author.identity.id]: 2 } });
  const wanter = await probe(me, { have: { [author.identity.id]: 0, [me.identity.id]: 0 } });
  await until(() => me.swarm.peers().every((p) => p.remote), { message: 'identified' });
  assert.equal(me.swarm.holders(author.identity.id), 1, 'only the one that holds it');
  assert.equal(me.swarm.holders(me.identity.id), 1, 'the one that wants our log');
  assert.equal(me.swarm.holders(holder.id), 1, 'a peer serves its own log');
  wanter.conn.close();
  holder.conn.close();
  await until(() => me.swarm.size === 0, { message: 'closed' });
  assert.equal(me.swarm.holders(author.identity.id), 0);
});

test('evictOne closes the least useful connection, never the last holder of a protected author', async () => {
  const [me, author] = await Promise.all([createNode(), createNode()]);
  const useful = await probe(me);
  const idle = await probe(me);
  const onlyHolder = await probe(me, { have: { [author.identity.id]: 2 } });
  await until(() => me.swarm.peers().every((p) => p.remote), { message: 'identified' });
  const other = await createNode();
  await postMany(other, 1);
  useful.send({ t: 'msgs', msgs: other.store.entries(other.identity.id).map((e) => e.msg) });
  await until(() => me.store.latest(other.identity.id), { message: 'useful peer delivered' });

  assert.equal(me.swarm.evictOne({ protectedAuthors: [author.identity.id] }), true);
  assert.equal(idle.conn.closed, true, 'the idle peer went first');
  assert.equal(onlyHolder.conn.closed, false);

  assert.equal(me.swarm.evictOne({ protectedAuthors: [author.identity.id] }), true);
  assert.equal(useful.conn.closed, true, 'then the useful one, because the other is protected');
  assert.equal(me.swarm.evictOne({ protectedAuthors: [author.identity.id] }), false, 'the last holder stays');
});

test('hello carries extra fields, and accepted hellos are announced', async () => {
  const a = await createNode({ helloExtras: () => ({ trackers: ['wss://a.example'], t: 'not-hello', v: 99 }) });
  const b = await createNode();
  const heard = [];
  b.swarm.on('hello', (remote, frame) => heard.push({ remote, trackers: frame.trackers }));
  link(a, b);
  await until(() => heard.length === 1, { message: 'hello event' });
  assert.deepEqual(heard[0], { remote: a.identity.author, trackers: ['wss://a.example'] });
  assert.equal(b.swarm.peers()[0].remote, a.identity.author, 'extras cannot override the swarm’s own fields');
});

// ------------------------------------------------------------ chunked clocks

/** A syntactically valid author id, without the cost of a real keypair.
 *  Padded with '-', which base36 never produces, so no two ids collide. */
const fakeId = (i) => ('A' + i.toString(36)).padEnd(43, '-');

test('a clock too large for one frame is split over hello and have frames', async () => {
  const node = await createNode();
  const wanted = Array.from({ length: 4000 }, (_, i) => fakeId(i));
  node.swarm.setWanted(wanted);
  const [mine, theirs] = connPair();
  node.swarm.add(theirs);

  const hello = theirs.sent.find((f) => f.t === 'hello');
  const haves = theirs.sent.filter((f) => f.t === 'have');
  assert.ok(haves.length >= 2, `expected continuation frames, got ${haves.length}`);
  assert.equal(hello.more, true, 'the hello says more follow');
  for (const f of haves.slice(0, -1)) assert.equal(f.more, true);
  assert.equal(haves.at(-1).more, undefined, 'the last chunk says nothing more follows');
  // Every frame has to fit the smallest data-channel message any browser takes.
  for (const f of [hello, ...haves]) {
    assert.ok(JSON.stringify(f).length < 64 * 1024, `frame of ${JSON.stringify(f).length} chars`);
  }
  const whole = Object.assign({}, hello.have, ...haves.map((f) => f.have));
  assert.deepEqual(Object.keys(whole).sort(), [...wanted].sort(), 'every wanted log is announced, once');
  mine.close();
});

test('a chunked clock is answered only once it is whole', async () => {
  const [a, other] = await Promise.all([createNode(), createNode()]);
  await postMany(a, 2, 'a');
  await postMany(other, 2, 'o');
  link(a, other);
  await until(() => sameClock(a, other), { message: 'sync' });

  // The identity comes first: add() starts the hello timer, so anything slow
  // between the two races it.
  const id = (await createIdentity()).id;
  const [mine, theirs] = connPair();
  a.swarm.add(theirs);
  const msgs = () => theirs.sent.filter((f) => f.t === 'msgs').flatMap((f) => f.msgs);
  // Chunk one alone would already have a's whole log to answer with.
  mine.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, author: id, all: false, have: { [a.identity.id]: 0 }, more: true }));
  await sleep(30);
  assert.deepEqual(msgs(), [], 'nothing is pushed while more chunks are promised');

  mine.send(JSON.stringify({ t: 'have', have: { [other.identity.id]: 1 } }));
  await until(() => msgs().length === 3, { message: 'the answer to the whole clock' });
  assert.deepEqual(
    msgs().map((m) => [m.author === a.identity.id ? 'a' : 'other', m.seq]),
    [
      ['a', 1],
      ['a', 2],
      ['other', 2],
    ],
    'both chunks are honoured: all of a, and only what other lacks',
  );
  mine.close();
});

test('a promised clock that never arrives is answered with what did', async () => {
  // Short enough to keep the test quick, long enough that a loaded runner
  // still gets the hello in before the hello timer closes the connection.
  const node = await createNode({ helloTimeout: 200 });
  await postMany(node, 2);
  const id = (await createIdentity()).id; // before add(), which starts that timer
  const [mine, theirs] = connPair();
  node.swarm.add(theirs);
  mine.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, author: id, all: false, have: { [node.identity.id]: 0 }, more: true }));
  await until(() => theirs.sent.some((f) => f.t === 'msgs'), { message: 'the wait gives up and answers' });
  assert.equal(node.swarm.peers().length, 1, 'the connection stays open');

  // A late chunk after that is ignored rather than answered twice.
  const before = theirs.sent.filter((f) => f.t === 'msgs').length;
  mine.send(JSON.stringify({ t: 'have', have: { [id]: 0 } }));
  await sleep(30);
  assert.equal(theirs.sent.filter((f) => f.t === 'msgs').length, before);
  mine.close();
});

test('a have frame before any hello is ignored', async () => {
  const node = await createNode();
  await postMany(node, 2);
  const [mine, theirs] = connPair();
  node.swarm.add(theirs);
  mine.send(JSON.stringify({ t: 'have', have: { [node.identity.id]: 0 } }));
  await sleep(30);
  assert.deepEqual(theirs.sent.filter((f) => f.t === 'msgs'), [], 'no state before the sender is identified');
  mine.close();
});
