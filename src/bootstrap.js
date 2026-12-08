// Startup without any UI: checks, profile lock, storage, identity, networking.
// Returns the services the interface works with, or throws a BootError that
// the UI shows as a full-page message.
//
// URL parameters:
//   ?profile=<name>    separate identity and database (e.g. one per tab for testing)
//   ?trackers=<urls>   comma-separated ws(s):// tracker URLs instead of the kept
//                      list (TrackerBook): exactly these, nothing learned or shared

import { isSupported } from './core/crypto.js';
import { IdbBackend } from './core/idb-backend.js';
import { loadOrCreateIdentity } from './core/identity.js';
import { Store } from './core/store.js';
import { BlobStore } from './core/blobs.js';
import { createBackupService } from './core/backup.js';
import { Swarm } from './net/swarm.js';
import { Network } from './net/network.js';
import { Rooms } from './net/rooms.js';
import { BlobExchange } from './net/blob-exchange.js';
import { Media } from './net/media.js';
import { TrackerBook } from './net/tracker-book.js';
import { turnConfig, NO_TURN } from './net/turn.js';
import { createDeviceService } from './net/pairing.js';

const NAMESPACE = 'p2p-social/v1';
// imagePrefetch: 'always' | 'unmetered' | 'never' (DESIGN.md §7.2)
// turn: the person's own relay, off until they set one (DESIGN.md §5)
const DEFAULT_SETTINGS = { internet: true, local: true, rooms: true, imagePrefetch: 'unmetered', turn: NO_TURN };
const PROFILE_RE = /^[A-Za-z0-9_-]{1,32}$/;

/** A startup failure with a message meant for the person using the app. */
export class BootError extends Error {
  constructor(title, ...paragraphs) {
    super(title);
    this.title = title;
    this.paragraphs = paragraphs;
  }
}

/** The ?trackers= override, or null to use the kept list. */
function trackersFrom(param) {
  if (!param) return null;
  const urls = param.split(',').filter((url) => {
    try {
      return ['ws:', 'wss:'].includes(new URL(url).protocol);
    } catch {
      return false;
    }
  });
  return urls.length ? urls : null;
}

/**
 * Hold an exclusive Web Lock for this profile for the life of the page, so two
 * tabs never write the same log (which would fork it). False if already held.
 */
function lockProfile(name) {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    navigator.locks.request(`p2p-social/profile/${name}`, { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock ? new Promise(() => {}) : undefined;
    });
  });
}

/**
 * True on a connection the browser reports as metered (Save-Data, or mobile
 * data). Only Chromium browsers report it; elsewhere this is always false and
 * the "Images" setting is the way to save data.
 */
function isMetered() {
  const connection = navigator.connection;
  return Boolean(connection && (connection.saveData || connection.type === 'cellular'));
}

/**
 * @returns {Promise<{ store, blobs, swarm, network, rooms, media, backups, devices, identity, settings, saveSettings, profileName }>}
 */
export async function bootstrap(params = new URLSearchParams(location.search)) {
  const profileName = params.get('profile') ?? 'default';

  if (!PROFILE_RE.test(profileName)) {
    throw new BootError('Invalid profile name', 'Use 1–32 letters, digits, "-" or "_", e.g. ?profile=alice.');
  }
  if (!window.isSecureContext) {
    throw new BootError('A secure connection is required', 'Open this app over HTTPS, or on http://localhost while developing.');
  }
  if (!(await isSupported())) {
    throw new BootError(
      'This browser is not supported',
      'Wisp needs Ed25519 and X25519 in the Web Crypto API. Use a current version of Chrome, Edge, Firefox or Safari.',
    );
  }
  if (!(await lockProfile(profileName))) {
    throw new BootError(
      'Already open in another tab',
      `The profile "${profileName}" is open in another tab of this browser. Use that tab, or open a different profile by adding ?profile=<name> to the address.`,
    );
  }

  if (profileName !== 'default') document.title = `${profileName} · Wisp`;

  const backend = new IdbBackend(`p2p-social/${profileName}`);
  await backend.open();
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to evict our data

  const identity = await loadOrCreateIdentity(backend);
  const store = new Store(backend);
  await store.open();

  const saved = (await backend.getMeta('settings')) ?? {};
  // `turn` is merged a level deeper, so a settings object saved before it
  // existed (or by an older version) gains the missing fields, and so that
  // every boot gets its own object for the interface to edit.
  const settings = { ...DEFAULT_SETTINGS, ...saved, turn: { ...NO_TURN, ...(saved.turn ?? {}) } };
  const saveSettings = (value) => backend.setMeta('settings', { ...value });

  const blobs = await new BlobStore(backend).open();
  const backups = await createBackupService({ backend, store, blobs, identity });
  const fixedTrackers = trackersFrom(params.get('trackers'));
  const trackerBook = fixedTrackers ? null : await new TrackerBook({ backend }).load();
  const swarm = new Swarm(store, identity, {
    blobs: true,
    helloExtras: () => (trackerBook ? { trackers: trackerBook.shareable() } : {}),
  });
  const exchange = new BlobExchange({ swarm, blobs }).start();
  const media = new Media({ store, blobs, exchange, me: identity.id, prefetch: settings.imagePrefetch, isMetered }).start();
  navigator.connection?.addEventListener?.('change', () => media.refresh());

  const network = new Network({
    swarm,
    namespace: NAMESPACE,
    trackers: fixedTrackers ?? trackerBook.active(),
    ...turnConfig(settings.turn),
  });
  if (trackerBook) {
    network.on('tracker-health', (url, ok) => trackerBook.record(url, ok));
    swarm.on('hello', (remote, frame) => trackerBook.learn(remote, frame.trackers));
    trackerBook.on('change', () => network.setTrackers(trackerBook.active()));
    trackerBook.start();
  }
  const rooms = new Rooms({ network, swarm, store, me: identity.id, enabled: settings.rooms }).start();
  const devices = createDeviceService({ backend, store, identity, network });
  if (settings.internet) network.enableInternet();
  if (settings.local) network.enableLocal();
  // Leaving the page: stop discovery and close every connection, so peers see
  // us go at once. Left to the browser, the connections would linger at the
  // peers' end until WebRTC gives up on them (~15 s).
  window.addEventListener('pagehide', () => {
    trackerBook?.stop(); // saves what it learned
    rooms.stop();
    network.stop();
    swarm.close();
  });
  // A page restored from the back/forward cache has nothing running: start over.
  window.addEventListener('pageshow', (event) => event.persisted && location.reload());

  return { store, blobs, swarm, network, rooms, media, backups, devices, identity, settings, saveSettings, profileName };
}
