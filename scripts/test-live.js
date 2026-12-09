// Live check against the real public WebTorrent trackers (needs internet).
// Two separate headless Chrome instances, so they can't meet over
// BroadcastChannel: the only way to connect is through the trackers.
// Not part of `npm run test:browser`: it depends on third-party servers.
//
//   npm run test:live

import { startServer } from './serve.js';
import { launchChrome, sleep } from './lib/chrome.js';
import { buildApp } from './lib/build.js';
import { randomId } from '../src/core/encoding.js';

const TIMEOUT_MS = 120_000;

async function onboard(page, name) {
  await page.waitFor(`document.querySelector('.welcome input[name=name]')`, { message: `${name}: welcome form` });
  await page.fill('.welcome input[name=name]', name);
  await page.evaluate(`document.querySelector('.welcome button[type=submit]').click()`);
  await page.waitFor(`document.querySelector('.composer textarea')`, { message: `${name}: composer` });
}

const trackerStatus = (page) =>
  page.evaluate(`(async () => {
    location.hash = '#/network';
    await new Promise((r) => setTimeout(r, 300));
    return [...document.querySelectorAll('.status-list li')].slice(0, 3)
      .map((li) => '  ' + [...li.children].map((c) => c.textContent.trim()).filter(Boolean).join('  ')).join('\\n');
  })()`);

async function main() {
  const appPath = await buildApp();
  const server = await startServer({ port: 0 });
  const base = `http://127.0.0.1:${server.address().port}${appPath}`;
  const browsers = [await launchChrome(), await launchChrome()];
  try {
    // A fresh profile name per run keeps tracker swarms from older runs irrelevant.
    // lang=en because the checks below read English wording.
    const run = randomId(6);
    const [alice, bob] = await Promise.all([
      browsers[0].openPage(`${base}/?profile=live-a-${run}&lang=en`),
      browsers[1].openPage(`${base}/?profile=live-b-${run}&lang=en`),
    ]);
    await onboard(alice, 'Live Alice');
    await onboard(bob, 'Live Bob');

    const text = `live check ${run}`;
    await alice.fill('.composer textarea', text);
    await alice.evaluate(`document.querySelector('.composer button[type=submit]').click()`);
    await bob.evaluate(`location.hash = '#/everyone'`);

    const started = Date.now();
    console.log('Waiting for the two browsers to meet through the public trackers…');
    try {
      await bob.waitFor(`[...document.querySelectorAll('.post-text')].some((p) => p.textContent === ${JSON.stringify(text)})`, {
        timeout: TIMEOUT_MS,
        message: "alice's post at bob",
      });
    } catch (err) {
      console.error(`✘ ${err.message}`);
      console.error('Tracker status (bob):\n' + (await trackerStatus(bob)));
      return false;
    }
    console.log(`✔ Post delivered via tracker-signaled WebRTC in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    console.log('Tracker status (bob):\n' + (await trackerStatus(bob)));

    // Bob keeps his tracker list (DESIGN.md §5.1): saved, with the site's list,
    // the trackers that answered him, and those Alice named in her hello.
    try {
      const saved = await bob.waitFor(
        `(async () => {
          const db = await new Promise((resolve, reject) => {
            const r = indexedDB.open(${JSON.stringify(`p2p-social/live-b-${run}`)});
            r.onsuccess = () => resolve(r.result);
            r.onerror = () => reject(r.error);
          });
          const book = await new Promise((resolve) => {
            const r = db.transaction('meta').objectStore('meta').get('trackers');
            r.onsuccess = () => resolve(r.result);
          });
          db.close();
          const entries = book?.entries ?? [];
          const answered = entries.filter((e) => e.lastOk > 0).length;
          const named = entries.filter((e) => e.reporters.length > 0).length;
          return book?.siteFetchedAt > 0 && answered > 0 && named > 0 && { answered, named, known: entries.length };
        })()`,
        { timeout: 15_000, message: "bob's saved tracker list" },
      );
      console.log(`✔ Tracker list saved: ${saved.known} known, ${saved.answered} answered, ${saved.named} named by alice`);
    } catch (err) {
      console.error(`✘ ${err.message}`);
      return false;
    }
    await sleep(100);
    return true;
  } finally {
    for (const browser of browsers) await browser.close();
    server.close();
  }
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
