// App bootstrap: checks, profile lock, storage, identity, networking, UI.
//
// URL parameters:
//   ?profile=<name>    separate identity and database (e.g. one per tab for testing)
//   ?trackers=<urls>   comma-separated ws(s):// tracker URLs instead of the defaults

import { h } from './ui/dom.js';
import { isSupported } from './core/crypto.js';
import { IdbBackend } from './core/idb-backend.js';
import { loadOrCreateIdentity } from './core/identity.js';
import { Store } from './core/store.js';
import { Swarm } from './net/swarm.js';
import { Network } from './net/network.js';
import { Rooms } from './net/rooms.js';
import { DEFAULT_TRACKERS } from './net/tracker-signaling.js';
import { App } from './ui/app.js';

const NAMESPACE = 'p2p-social/v1';
const DEFAULT_SETTINGS = { internet: true, local: true, rooms: true };
const PROFILE_RE = /^[A-Za-z0-9_-]{1,32}$/;

const root = document.getElementById('app');

function fail(title, ...paragraphs) {
  root.replaceChildren(h('section', { class: 'card fatal' }, h('h1', null, title), paragraphs.map((p) => h('p', null, p))));
}

function trackersFrom(param) {
  if (!param) return DEFAULT_TRACKERS;
  const urls = param.split(',').filter((url) => {
    try {
      return ['ws:', 'wss:'].includes(new URL(url).protocol);
    } catch {
      return false;
    }
  });
  return urls.length ? urls : DEFAULT_TRACKERS;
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

async function main() {
  const params = new URLSearchParams(location.search);
  const profileName = params.get('profile') ?? 'default';

  if (!PROFILE_RE.test(profileName)) {
    return fail('Invalid profile name', 'Use 1–32 letters, digits, "-" or "_", e.g. ?profile=alice.');
  }
  if (!window.isSecureContext) {
    return fail('A secure connection is required', 'Open this app over HTTPS, or on http://localhost while developing.');
  }
  if (!(await isSupported())) {
    return fail(
      'This browser is not supported',
      'p2p·social needs Ed25519 and X25519 in the Web Crypto API. Use a current version of Chrome, Edge, Firefox or Safari.',
    );
  }
  if (!(await lockProfile(profileName))) {
    return fail(
      'Already open in another tab',
      `The profile "${profileName}" is open in another tab of this browser. Use that tab, or open a different profile by adding ?profile=<name> to the address.`,
    );
  }

  if (profileName !== 'default') document.title = `${profileName} · p2p·social`;

  const backend = new IdbBackend(`p2p-social/${profileName}`);
  await backend.open();
  navigator.storage?.persist?.().catch(() => {}); // ask the browser not to evict our data

  const identity = await loadOrCreateIdentity(backend);
  const store = new Store(backend);
  await store.open();

  const settings = { ...DEFAULT_SETTINGS, ...((await backend.getMeta('settings')) ?? {}) };
  const saveSettings = (value) => backend.setMeta('settings', { ...value });

  const swarm = new Swarm(store, identity);
  const network = new Network({ swarm, namespace: NAMESPACE, trackers: trackersFrom(params.get('trackers')) });
  const rooms = new Rooms({ network, swarm, store, me: identity.id, enabled: settings.rooms }).start();
  if (settings.internet) network.enableInternet();
  if (settings.local) network.enableLocal();
  window.addEventListener('pagehide', () => {
    rooms.stop();
    network.stop();
  });

  new App({ root, store, swarm, network, rooms, identity, settings, saveSettings, profileName }).start();
}

main().catch((err) => {
  console.error(err);
  fail('Something went wrong while starting', String(err?.message ?? err));
});
