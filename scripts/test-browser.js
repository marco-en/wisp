// Browser tests in headless Chrome (no dependencies):
//   1. test/browser/ — IndexedDB, WebRTC, tab and tracker signaling
//   2. test/e2e/app-scenario.js — two people using the real app (built first, served at /dist/)
// A mock WebTorrent tracker runs locally; no real tracker is contacted.
//
//   npm run test:browser [-- --screenshots <dir>]     (CHROME_PATH to pick a binary)

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { startServer } from './serve.js';
import { startMockTracker } from './lib/mock-tracker.js';
import { launchChrome } from './lib/chrome.js';
import { buildApp } from './lib/build.js';
import { runAppScenario } from '../test/e2e/app-scenario.js';

const UNIT_TIMEOUT_MS = 120_000;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

async function runUnitPage(chrome, base, trackerUrl) {
  const page = await chrome.openPage(`${base}/test/browser/?tracker=${encodeURIComponent(trackerUrl)}`);
  try {
    const raw = await page.waitFor('window.__testResult && JSON.stringify(window.__testResult)', {
      timeout: UNIT_TIMEOUT_MS,
      message: 'browser unit tests',
    });
    const { report, failures } = JSON.parse(raw);
    console.log(report);
    return failures.length === 0;
  } catch (err) {
    console.error(err.message);
    if (page.errors.length) console.error('Page errors:\n' + page.errors.join('\n'));
    return false;
  } finally {
    await page.close();
  }
}

async function main() {
  const screenshotDir = argValue('--screenshots');
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

  const appPath = await buildApp();
  const server = await startServer({ port: 0 });
  const tracker = await startMockTracker();
  const base = `http://127.0.0.1:${server.address().port}`;
  const chrome = await launchChrome();
  try {
    console.log('— browser unit tests');
    const unitOk = await runUnitPage(chrome, base, tracker.url);

    console.log('\n— app scenario');
    const results = await runAppScenario({ chrome, base: base + appPath, trackerUrl: tracker.url, screenshotDir });
    for (const r of results) console.log(r.ok ? `✔ ${r.name} (${r.ms} ms)` : `✘ ${r.name}\n    ${r.error}`);
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    if (screenshotDir) console.log(`Screenshots in ${path.resolve(screenshotDir)}`);
    return unitOk && failed === 0;
  } finally {
    await chrome.close();
    await tracker.close();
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
