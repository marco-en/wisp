import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Emitter } from '../src/core/emitter.js';
import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { loadOrCreateIdentity } from '../src/core/identity.js';
import { linkDevices } from '../src/core/devices.js';
import { buildViews } from '../src/core/views.js';
import { Swarm } from '../src/net/swarm.js';
import {
  CODE_LENGTH,
  PairingError,
  createDeviceService,
  formatPairingCode,
  newPairingCode,
  normalizePairingCode,
  pairingSecrets,
} from '../src/net/pairing.js';
import { connPair, link, sameClock, until } from './helpers.js';

/** Stands in for the trackers: networks that join the same pairing topic get connected. */
class Hub {
  rooms = new Map(); // topic -> Set(FakeNetwork)

  join(network, topic) {
    let room = this.rooms.get(topic);
    if (!room) this.rooms.set(topic, (room = new Set()));
    for (const other of room) {
      const [a, b] = connPair();
      setTimeout(() => {
        network.emit('pairing', a, topic);
        other.emit('pairing', b, topic);
      }, 0);
    }
    room.add(network);
  }

  leave(network, topic) {
    this.rooms.get(topic)?.delete(network);
  }
}

class FakeNetwork extends Emitter {
  constructor(hub, { online = true } = {}) {
    super();
    this.hub = hub;
    this.online = online;
  }
  joinPairing(topic) {
    if (this.online) this.hub.join(this, topic);
    return this.online;
  }
  leavePairing(topic) {
    this.hub.leave(this, topic);
  }
}

/** A browser profile: backend, store, the identity it loads, a network and the device service. */
async function browser(hub, options) {
  const backend = new MemoryBackend();
  const identity = await loadOrCreateIdentity(backend);
  const store = new Store(backend);
  await store.open();
  const network = new FakeNetwork(hub, options);
  const devices = createDeviceService({ backend, store, identity, network });
  return { backend, identity, store, network, devices };
}

/** The same profile after a reload: what it stored, loaded again. */
async function reload(profile, hub) {
  const identity = await loadOrCreateIdentity(profile.backend);
  const store = new Store(profile.backend);
  await store.open();
  const network = new FakeNetwork(hub);
  return { ...profile, identity, store, network, devices: createDeviceService({ backend: profile.backend, store, identity, network }), swarm: new Swarm(store, identity) };
}

async function alice(hub) {
  const main = await browser(hub);
  await main.store.publish(main.identity, 'profile', { name: 'Alice', enc: main.identity.encryptionPublicKey });
  await main.store.publish(main.identity, 'post', { text: 'from the laptop' });
  return main;
}

test('pairing codes: random, typed loosely, shown in groups', () => {
  const code = newPairingCode();
  assert.equal(code.length, CODE_LENGTH);
  assert.notEqual(newPairingCode(), code);
  assert.equal(normalizePairingCode(formatPairingCode(code).toLowerCase()), code);
  assert.equal(normalizePairingCode(' 0oO1iL ' + code.slice(6)), '000111' + code.slice(6));
  assert.equal(normalizePairingCode(code.slice(1)), null);
  assert.equal(normalizePairingCode(code.slice(1) + 'U'), null);
  assert.match(formatPairingCode(code), /^\w{5}-\w{5}-\w{5}-\w{5}$/);
});

test('a new device links to the main device and continues as the same person', async () => {
  const hub = new Hub();
  const laptop = await alice(hub);
  const phone = await browser(hub);
  const throwaway = phone.identity.id;

  const linking = phone.devices.link('Phone');
  const [added, joined] = await Promise.all([laptop.devices.add(formatPairingCode(linking.code).toLowerCase()), linking.done]);
  assert.equal(added.name, 'Phone');
  assert.deepEqual(joined, { root: laptop.identity.id, name: 'Alice' });
  assert.equal(hub.rooms.values().next().value.size, 0, 'both left the pairing room');

  // The laptop's log now lists the phone; the phone holds the whole log.
  const links = linkDevices(laptop.store);
  assert.equal(links.device(added.key).root, laptop.identity.id);
  assert.ok(sameClock(laptop, phone));

  // After its reload the phone is Alice, writing its own log.
  const phone2 = await reload(phone, hub);
  assert.equal(phone2.identity.id, laptop.identity.id);
  assert.notEqual(phone2.identity.id, throwaway);
  assert.equal(phone2.identity.author, added.key);
  assert.equal(phone2.identity.isRoot, false);
  assert.equal(phone2.identity.encryptionPublicKey, laptop.identity.encryptionPublicKey);
  const post = await phone2.store.publish(phone2.identity, 'post', { text: 'from the phone' });

  // Replicated to a third peer, the phone's post is Alice's.
  const bob = { store: new Store(new MemoryBackend()), identity: await loadOrCreateIdentity(new MemoryBackend()) };
  await bob.store.open();
  bob.swarm = new Swarm(bob.store, bob.identity);
  const laptopSwarm = new Swarm(laptop.store, laptop.identity);
  link(phone2, { swarm: laptopSwarm });
  link({ swarm: laptopSwarm }, bob);
  await until(() => bob.store.get(post.id), { message: "the phone's post at bob" });
  const v = buildViews(bob.store, bob.identity.id);
  assert.equal(v.authorOf(bob.store.get(post.id)), laptop.identity.id);
  assert.deepEqual(v.postsBy(laptop.identity.id).map((e) => e.msg.body.text).sort(), ['from the laptop', 'from the phone']);
  laptopSwarm.close();
  phone2.swarm.close();
  bob.swarm.close();
});

test('someone in the pairing room without the code gets nowhere', async () => {
  const hub = new Hub();
  const laptop = await alice(hub);
  const phone = await browser(hub);
  const linking = phone.devices.link('Phone');
  const { topic } = await pairingSecrets(linking.code);

  // An intruder sits in the room first (it saw the room on a tracker, not the code).
  const intruder = new FakeNetwork(hub);
  const seen = [];
  intruder.on('pairing', (conn) => {
    conn.on('message', (data) => seen.push(data));
    conn.send(JSON.stringify({ t: 'pair', iv: 'A'.repeat(16), ct: 'B'.repeat(40) }));
  });
  intruder.joinPairing(topic);

  const added = await laptop.devices.add(linking.code);
  await linking.done;
  assert.equal(linkDevices(laptop.store).device(added.key).root, laptop.identity.id);
  assert.ok(seen.length > 0, 'the intruder got frames');
  assert.ok(seen.every((data) => !data.includes(laptop.identity.id) && !data.includes('Alice')), 'and could read none of them');
});

test('the main device can stop waiting; offline, it says how to fix it', async () => {
  const hub = new Hub();
  const laptop = await alice(hub);
  const controller = new AbortController();
  const waiting = laptop.devices.add(newPairingCode(), { signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, (err) => err instanceof PairingError && err.message === 'Cancelled.');
  await assert.rejects(laptop.devices.add('too short'), PairingError);

  const offline = await browser(hub, { online: false });
  await assert.rejects(offline.devices.link('Phone').done, /Turn on Internet/);
});

test('only the main device adds devices', async () => {
  const hub = new Hub();
  const laptop = await alice(hub);
  const phone = await browser(hub);
  const linking = phone.devices.link('Phone');
  await Promise.all([laptop.devices.add(linking.code), linking.done]);
  const phone2 = await reload(phone, hub);

  const tablet = await browser(hub);
  const second = tablet.devices.link('Tablet');
  await assert.rejects(phone2.devices.add(second.code), /main device/);
  second.cancel();
  await assert.rejects(second.done, PairingError);
  assert.equal(linkDevices(laptop.store).devicesOf(laptop.identity.id).length, 1);
});

test('a removed device stops counting after its last message the main device held', async () => {
  const hub = new Hub();
  const laptop = await alice(hub);
  const phone = await browser(hub);
  const linking = phone.devices.link('Phone');
  const [added] = await Promise.all([laptop.devices.add(linking.code), linking.done]);
  const phone2 = await reload(phone, hub);
  const laptopSwarm = new Swarm(laptop.store, laptop.identity);
  link(phone2, { swarm: laptopSwarm });
  const kept = await phone2.store.publish(phone2.identity, 'post', { text: 'before removal' });
  await until(() => laptop.store.get(kept.id), { message: 'the post at the laptop' });

  await laptop.devices.remove(added.key);
  assert.equal(linkDevices(laptop.store).device(added.key).upTo, 1);
  const late = await phone2.store.publish(phone2.identity, 'post', { text: 'after removal' });
  await until(() => laptop.store.get(late.id), { message: 'the late post at the laptop' });
  const v = buildViews(laptop.store, laptop.identity.id);
  assert.deepEqual(v.postsBy(laptop.identity.id).map((e) => e.msg.body.text).sort(), ['before removal', 'from the laptop']);
  laptopSwarm.close();
  phone2.swarm.close();
});
