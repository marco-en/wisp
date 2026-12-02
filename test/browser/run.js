// In-browser tests for code that needs browser APIs (IndexedDB).
// Results go to the page and to window.__testResult for scripts/test-browser.js.

import { isSupported } from '../../src/core/crypto.js';
import { randomId } from '../../src/core/encoding.js';
import { verifyMessage } from '../../src/core/feed.js';
import { loadOrCreateIdentity } from '../../src/core/identity.js';
import { IdbBackend } from '../../src/core/idb-backend.js';
import { Store } from '../../src/core/store.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, message) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}: expected ${e}, got ${a}`);
}

function deleteDatabase(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function withDatabase(fn) {
  const name = `p2p-social-test-${randomId(8)}`;
  try {
    await fn(name);
  } finally {
    await deleteDatabase(name);
  }
}

test('WebCrypto supports Ed25519 and X25519', async () => {
  assert(await isSupported(), 'Ed25519/X25519 not supported');
});

test('IdbBackend keeps messages and identity keys across reopen', async () => {
  await withDatabase(async (name) => {
    const backend = new IdbBackend(name);
    await backend.open();
    const identity = await loadOrCreateIdentity(backend);
    const store = new Store(backend);
    await store.open();
    await store.publish(identity, 'profile', { name: 'Alice', enc: identity.encryptionPublicKey });
    await store.publish(identity, 'post', { text: 'one' });
    const last = await store.publish(identity, 'post', { text: 'two' });
    backend.close();

    const reopenedBackend = new IdbBackend(name);
    await reopenedBackend.open();
    const reloaded = await loadOrCreateIdentity(reopenedBackend);
    assertEqual(reloaded.id, identity.id, 'identity id after reopen');
    assert(reloaded.signingKey instanceof CryptoKey, 'signing key restored as a CryptoKey');

    const reopened = new Store(reopenedBackend);
    await reopened.open();
    assertEqual(reopened.clock(), { [identity.id]: 3 }, 'clock after reopen');
    assertEqual(reopened.latest(identity.id), { seq: 3, id: last.id }, 'latest after reopen');

    // Keys loaded from IndexedDB still produce valid signatures that continue the log.
    const next = await reopened.publish(reloaded, 'post', { text: 'three' });
    assertEqual(next.msg.prev, last.id, 'prev links to the message before reopen');
    assert((await verifyMessage(next.msg)).ok, 'message signed with restored keys verifies');
    reopenedBackend.close();
  });
});

test('IdbBackend meta values round-trip', async () => {
  await withDatabase(async (name) => {
    const backend = new IdbBackend(name);
    await backend.open();
    assertEqual(await backend.getMeta('missing'), undefined, 'missing key');
    await backend.setMeta('settings', { internet: true, rooms: ['a', 'b'] });
    assertEqual(await backend.getMeta('settings'), { internet: true, rooms: ['a', 'b'] }, 'stored value');
    backend.close();
  });
});

const out = document.getElementById('out');
const lines = [];
const failures = [];
for (const { name, fn } of tests) {
  try {
    await fn();
    lines.push(`✔ ${name}`);
  } catch (err) {
    lines.push(`✘ ${name}\n    ${err?.stack ?? err}`);
    failures.push({ name, error: String(err?.message ?? err) });
  }
}
lines.push('', `${tests.length - failures.length} passed, ${failures.length} failed`);
out.textContent = lines.join('\n');
window.__testResult = { total: tests.length, failures, report: out.textContent };
