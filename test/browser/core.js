// Browser tests for storage (IndexedDB) and WebCrypto support.

import { test, assert, assertEqual } from './harness.js';
import { isSupported } from '../../src/core/crypto.js';
import { randomId } from '../../src/core/encoding.js';
import { createMessage, verifyMessage } from '../../src/core/feed.js';
import { createIdentity, loadOrCreateIdentity } from '../../src/core/identity.js';
import { IdbBackend } from '../../src/core/idb-backend.js';
import { Store } from '../../src/core/store.js';
import { BlobStore } from '../../src/core/blobs.js';
import { makePostImage } from './images.js';

function deleteDatabase(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function withDatabase(fn) {
  const name = `wisp-test-${randomId(8)}`;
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

test('IdbBackend keeps strands apart from the logs it replicates', async () => {
  await withDatabase(async (name) => {
    const backend = new IdbBackend(name);
    await backend.open();
    const identity = await loadOrCreateIdentity(backend);
    const store = new Store(backend);
    await store.open();
    await store.publish(identity, 'profile', { name: 'Alice', enc: identity.encryptionPublicKey });

    // A strand is an ordinary log (docs/MESSAGING.md §3.2); only where it is
    // kept makes it one. Nothing writes these yet: the store is here so that
    // stage C needs no schema upgrade.
    const strand = await createIdentity();
    const body = { k: [{ t: 'A'.repeat(11), h: 'H'.repeat(72), w: 'W'.repeat(64) }], c: 'C'.repeat(256) };
    const first = await createMessage(strand, null, 'chat', body);
    const second = await createMessage(strand, { seq: 1, id: first.id }, 'chat', body);
    await backend.putStrandMessage({ ...second, receivedAt: 2 });
    await backend.putStrandMessage({ ...first, receivedAt: 1 });
    backend.close();

    const reopened = new IdbBackend(name);
    await reopened.open();
    const kept = await reopened.loadStrand(strand.id);
    assertEqual(kept.map((entry) => entry.msg.seq), [1, 2], 'strand entries in seq order after reopen');
    assert((await verifyMessage(kept[1].msg)).ok, 'a strand entry is validated like any message');
    assertEqual((await reopened.loadStrands()).length, 2, 'every strand entry');
    assertEqual(await reopened.loadStrand(identity.id), [], 'a log with no strand entries');

    const logs = new Store(reopened);
    await logs.open();
    assertEqual(logs.clock(), { [identity.id]: 1 }, 'strands are not logs this device replicates');

    await reopened.deleteStrand(strand.id);
    assertEqual(await reopened.loadStrands(), [], 'a conversation left takes its strand with it');
    reopened.close();
  });
});

test('IdbBackend keeps image blobs and their metadata across reopen; an old database is upgraded', async () => {
  await withDatabase(async (name) => {
    // A version-1 database, as the app created before images existed.
    await new Promise((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('messages', { keyPath: 'id' }).createIndex('author', 'msg.author');
        request.result.createObjectStore('meta');
      };
      request.onsuccess = () => {
        request.result.close();
        resolve();
      };
      request.onerror = () => reject(request.error);
    });

    const backend = new IdbBackend(name);
    await backend.open();
    const blobs = await new BlobStore(backend).open();
    const { image, blobs: [display] } = await makePostImage({ label: 'idb' });
    assertEqual(await blobs.put(image.hash, display.bytes), true, 'stored');
    backend.close();

    const reopened = new IdbBackend(name);
    await reopened.open();
    const again = await new BlobStore(reopened).open();
    assert(again.has(image.hash), 'metadata after reopen');
    assertEqual(Array.from(await again.get(image.hash)), Array.from(display.bytes), 'bytes after reopen');
    assertEqual(await reopened.getBlob('missing'), undefined, 'missing blob');
    await reopened.deleteBlobs([image.hash]);
    assertEqual(await reopened.getBlob(image.hash), undefined, 'deleted');
    assertEqual(await reopened.loadBlobMeta(), [], 'metadata deleted');
    reopened.close();
  });
});
