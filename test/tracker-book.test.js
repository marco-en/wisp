import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TrackerBook, normalizeTrackerUrl } from '../src/net/tracker-book.js';
import { MemoryBackend } from '../src/core/memory-backend.js';

const DAY = 24 * 60 * 60_000;
const BUILTIN = ['wss://a.example', 'wss://b.example'];

/** A book on a fake clock; `site` is what trackers.json holds (a throw = unreachable). */
function setup({ backend = new MemoryBackend(), site = [], minWorking = 2 } = {}) {
  const clock = { now: 1_000 * DAY };
  const ctx = { backend, clock, site, changes: 0 };
  ctx.make = async () => {
    const book = new TrackerBook({
      backend,
      builtin: BUILTIN,
      now: () => clock.now,
      minWorking,
      fetchList: async () => {
        if (ctx.site instanceof Error) throw ctx.site;
        return ctx.site;
      },
    });
    book.on('change', () => ctx.changes++);
    return book.load();
  };
  return ctx;
}

const failTimes = (book, url, n) => {
  for (let i = 0; i < n; i++) book.record(url, false);
};

test('normalizeTrackerUrl keeps wss:// names and rejects the rest', () => {
  assert.equal(normalizeTrackerUrl('wss://Tracker.Example.com/'), 'wss://tracker.example.com');
  assert.equal(normalizeTrackerUrl('wss://tracker.example.com:443/announce'), 'wss://tracker.example.com/announce');
  assert.equal(normalizeTrackerUrl('wss://tracker.example.com:7073/announce'), 'wss://tracker.example.com:7073/announce');
  for (const bad of [
    'ws://tracker.example.com',
    'https://tracker.example.com',
    'wss://127.0.0.1',
    'wss://0x7f.1',
    'wss://[::1]',
    'wss://localhost',
    'wss://printer.local',
    'wss://router.lan',
    'wss://user:pw@tracker.example.com',
    'wss://tracker.example.com/#x',
    'wss://' + 'a'.repeat(200) + '.com',
    'not a url',
    42,
    null,
  ]) {
    assert.equal(normalizeTrackerUrl(bad), null, String(bad));
  }
});

test('the built-in list is the floor; the site list adds to it and is saved', async () => {
  const ctx = setup({ site: ['wss://c.example', 'wss://a.example/', 'ws://bad.example', 'wss://10.0.0.1'] });
  const book = await ctx.make();
  assert.deepEqual(book.active(), BUILTIN);
  assert.equal(await book.refresh(), true);
  assert.deepEqual(book.active(), [...BUILTIN, 'wss://c.example']);
  assert.equal(ctx.changes, 1);
  book.stop(); // saves

  const again = await setup({ backend: ctx.backend, site: new Error('offline') }).make();
  assert.deepEqual(again.active(), [...BUILTIN, 'wss://c.example'], 'restored without reaching the site');
  assert.equal(await again.refresh(), false);
  assert.deepEqual(again.active(), [...BUILTIN, 'wss://c.example'], 'a failed fetch takes nothing away');
});

test('an empty or broken site list never empties ours', async () => {
  const ctx = setup({ site: ['wss://c.example'] });
  const book = await ctx.make();
  await book.refresh();
  for (const site of [[], {}, ['junk', 'ws://x.example'], null]) {
    ctx.site = site;
    assert.equal(await book.refresh(), false);
    assert.deepEqual(book.active(), [...BUILTIN, 'wss://c.example']);
  }
});

test('a tracker dropped from the site list stays in use for 30 days of later fetches', async () => {
  const ctx = setup({ site: ['wss://c.example', 'wss://d.example'] });
  const book = await ctx.make();
  await book.refresh();
  ctx.site = ['wss://d.example'];
  ctx.clock.now += 10 * DAY;
  await book.refresh();
  assert.ok(book.active().includes('wss://c.example'), 'still in use during the grace period');
  ctx.clock.now += 21 * DAY;
  await book.refresh();
  assert.ok(!book.active().includes('wss://c.example'), 'out after the grace period');
  assert.ok(book.active().includes('wss://d.example'));
});

test('trackers named by peers need two identities, and wait in reserve while trusted ones work', async () => {
  const ctx = setup();
  const book = await ctx.make();
  book.learn('peer1', ['wss://r.example', 'wss://10.0.0.1', 'ws://x.example']);
  book.record('wss://a.example', true);
  book.record('wss://b.example', true);
  book.learn('peer1', ['wss://r.example']);
  assert.equal(book.entries().find((e) => e.url === 'wss://r.example').source, 'peers');
  assert.equal(book.entries().length, 3, 'invalid URLs are not kept');

  failTimes(book, 'wss://a.example', 3);
  failTimes(book, 'wss://b.example', 3);
  assert.ok(!book.active().includes('wss://r.example'), 'one identity is not enough');

  book.learn('peer2', ['wss://r.example']);
  assert.deepEqual(book.active(), [...BUILTIN, 'wss://r.example'], 'trusted ones down: the reserve comes in');

  book.record('wss://a.example', true);
  book.record('wss://b.example', true);
  assert.ok(book.active().includes('wss://r.example'), 'a reserve in use stays for the session');
  failTimes(book, 'wss://r.example', 3);
  assert.ok(!book.active().includes('wss://r.example'), 'until it goes down itself');
  failTimes(book, 'wss://a.example', 3);
  failTimes(book, 'wss://b.example', 3);
  assert.ok(!book.active().includes('wss://r.example'), 'not retried at once');
  ctx.clock.now += 2 * 60 * 60_000;
  book.record('wss://a.example', false); // any later event re-evaluates
  assert.ok(book.active().includes('wss://r.example'), 'retried an hour later');
});

test('a restart after the trusted trackers went down starts on the reserve', async () => {
  const ctx = setup();
  const book = await ctx.make();
  book.learn('peer1', ['wss://r.example']);
  book.learn('peer2', ['wss://r.example']);
  failTimes(book, 'wss://a.example', 3);
  failTimes(book, 'wss://b.example', 3);
  book.stop();

  const restarted = await setup({ backend: ctx.backend }).make();
  assert.deepEqual(restarted.active(), [...BUILTIN, 'wss://r.example']);
});

test('only one trusted tracker working is not enough', async () => {
  const ctx = setup();
  const book = await ctx.make();
  book.learn('peer1', ['wss://r.example']);
  book.learn('peer2', ['wss://r.example']);
  failTimes(book, 'wss://a.example', 3);
  assert.ok(book.active().includes('wss://r.example'));
});

test('peers are told about trackers that answered lately, most recent first', async () => {
  const ctx = setup({ site: ['wss://c.example'] });
  const book = await ctx.make();
  await book.refresh();
  assert.deepEqual(book.shareable(), [], 'nothing has answered yet');
  book.record('wss://b.example', true);
  ctx.clock.now += 1000;
  book.record('wss://c.example', true);
  assert.deepEqual(book.shareable(), ['wss://c.example', 'wss://b.example']);
  ctx.clock.now += 8 * DAY;
  assert.deepEqual(book.shareable(), []);
});

test('peer-named trackers are forgotten after 30 days, and cannot crowd out what worked', async () => {
  const ctx = setup();
  const book = await ctx.make();
  book.learn('peer1', ['wss://good.example']);
  book.learn('peer2', ['wss://good.example']);
  failTimes(book, 'wss://a.example', 3);
  book.record('wss://good.example', true); // in use as reserve, and it answered
  for (let i = 0; i < 100; i++) book.learn(`spammer${i}`, [`wss://spam${i}.example`]);
  assert.ok(book.entries().length <= 64, 'bounded');
  assert.ok(book.entries().some((e) => e.url === 'wss://good.example'), 'what worked is never evicted');
  book.stop();

  const aged = setup({ backend: ctx.backend, minWorking: 0 });
  aged.clock.now = ctx.clock.now + 31 * DAY;
  const later = await aged.make();
  assert.deepEqual(later.entries().map((e) => e.url), [...BUILTIN, 'wss://good.example'], 'only what worked is left');
  later.stop();

  const older = setup({ backend: ctx.backend, minWorking: 0 });
  older.clock.now = ctx.clock.now + 91 * DAY;
  assert.deepEqual((await older.make()).entries().map((e) => e.url), BUILTIN, 'and that too, three months on');
});

test('a tracker that worked before stays known as a fallback after it leaves the site list', async () => {
  const ctx = setup({ site: ['wss://c.example'] });
  const book = await ctx.make();
  await book.refresh();
  book.record('wss://c.example', true);
  ctx.site = ['wss://d.example'];
  ctx.clock.now += 31 * DAY;
  await book.refresh();
  assert.ok(!book.active().includes('wss://c.example'));
  failTimes(book, 'wss://a.example', 3);
  failTimes(book, 'wss://b.example', 3);
  failTimes(book, 'wss://d.example', 3);
  assert.ok(book.active().includes('wss://c.example'), 'used again when the trusted ones are down');
});
