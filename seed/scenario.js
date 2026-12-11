// Does a seed do what it is for? (docs/SEED.md §1)
//
// Alice posts and leaves. Bob arrives, alone, with nothing online but the seed
// — and must see her post anyway. That is the whole claim of this utility, and
// the thing that is false when there is no seed: Bob would see an empty feed
// and never come back.
//
//   npm run scenario          (in seed/, after npm install)
//
// Three separate browsers, so none of them can meet over BroadcastChannel, and
// a mock tracker, so nothing touches the public network. The seed is started as
// its own process, the way the service starts it, and is read through the health
// lines it logs.
//
// Slower than `npm run smoke` and it talks to real WebRTC, so it belongs where
// a minute is affordable.

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../scripts/lib/build.js';
import { startServer } from '../scripts/serve.js';
import { startMockTracker } from '../scripts/lib/mock-tracker.js';
import { launchChrome, sleep } from '../scripts/lib/chrome.js';

const SEED_DIR = path.dirname(fileURLToPath(import.meta.url));
const MEETING_TIMEOUT_S = 90;

/** A browser of one's own, so these three can only meet through the tracker. */
async function person(base, name, profile, trackers) {
  const browser = await launchChrome();
  const page = await browser.openPage(`${base}?profile=${profile}&lang=en&trackers=${trackers}`);
  await page.waitFor(`document.querySelector('.welcome input[name=name]')`, { message: `${name}: welcome form` });
  await page.fill('.welcome input[name=name]', name);
  await page.evaluate(`document.querySelector('.welcome button[type=submit]').click()`);
  await page.waitFor(`document.querySelector('.composer textarea')`, { message: `${name}: composer` });
  return { browser, page };
}

async function main() {
  const appPath = await buildApp();
  const server = await startServer({ port: 0 });
  const tracker = await startMockTracker();
  const base = `http://127.0.0.1:${server.address().port}${appPath}/`;
  const run = Date.now().toString(36);
  const dataDir = await mkdtemp(path.join(tmpdir(), 'wisp-seed-scenario-'));
  const text = `alice was here ${run}`;

  const seed = spawn('node', ['seed.js'], {
    cwd: SEED_DIR,
    env: {
      ...process.env,
      WISP_URL: base,
      WISP_PROFILE: `scenario-${run}`,
      WISP_NAME: 'Scenario Seed',
      WISP_DATA_DIR: dataDir,
      WISP_TRACKERS: tracker.url,
      WISP_INTERVAL_SECONDS: '10',
      WISP_CHROME: process.env.CHROME_PATH ?? '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let health = {};
  seed.stdout.on('data', (chunk) => {
    for (const line of String(chunk).trim().split('\n')) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.event === 'health') health = entry;
      else console.log(`  seed: ${line}`);
    }
  });

  const people = [];
  try {
    const alice = await person(base, 'Alice', `alice-${run}`, tracker.url);
    people.push(alice);
    await alice.page.fill('.composer textarea', text);
    await alice.page.evaluate(`document.querySelector('.composer button[type=submit]').click()`);
    console.log('✔ alice posted');

    // Her log is the seed's own profile and prekey, plus her three messages.
    for (let i = 0; i < MEETING_TIMEOUT_S; i++) {
      if (health.peers >= 1 && health.messages >= 5) break;
      await sleep(1000);
    }
    if (!(health.peers >= 1)) throw new Error(`the seed never met alice: ${JSON.stringify(health)}`);
    if (!(health.messages >= 5)) throw new Error(`the seed did not get her post: ${JSON.stringify(health)}`);
    console.log(`✔ the seed met her and holds her log: ${JSON.stringify(health)}`);

    await people.pop().browser.close();
    console.log('✔ alice is gone');

    const bob = await person(base, 'Bob', `bob-${run}`, tracker.url);
    people.push(bob);
    await bob.page.evaluate(`location.hash = '#/everyone'`);
    const started = Date.now();
    await bob.page.waitFor(`[...document.querySelectorAll('.post-text')].some((p) => p.textContent === ${JSON.stringify(text)})`, {
      timeout: MEETING_TIMEOUT_S * 1000,
      message: "alice's post at bob, which only the seed can have given him",
    });
    console.log(`✔ bob, who met nobody but the seed, sees her post ${((Date.now() - started) / 1000).toFixed(1)} s after opening the feed`);
    return true;
  } catch (error) {
    console.error(`✘ ${error.message}`);
    console.error(`  last health: ${JSON.stringify(health)}`);
    return false;
  } finally {
    seed.kill('SIGTERM');
    for (const { browser } of people) await browser.close().catch(() => {});
    tracker.close();
    server.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

main().then(
  (ok) => process.exit(ok ? 0 : 1),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
