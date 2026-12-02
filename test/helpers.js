// Shared test helpers (Node).

import { Emitter } from '../src/core/emitter.js';
import { Store } from '../src/core/store.js';
import { MemoryBackend } from '../src/core/memory-backend.js';
import { createIdentity } from '../src/core/identity.js';
import { Swarm } from '../src/net/swarm.js';

/** Resolve once `predicate()` is truthy; reject after `timeout` ms. */
export async function until(predicate, { timeout = 2000, message = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** In-memory stand-in for a Peer: asynchronous delivery, close propagates. */
export class FakeConn extends Emitter {
  constructor(initiator) {
    super();
    this.initiator = initiator;
    this.closed = false;
    this.other = null;
    this.sent = []; // every frame sent, parsed
  }

  send(data) {
    if (this.closed) throw new Error('closed');
    try {
      this.sent.push(JSON.parse(data));
    } catch {
      this.sent.push(data); // tests deliberately send junk
    }
    const other = this.other;
    setTimeout(() => other && !other.closed && other.emit('message', data), 0);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
    this.other?.close();
  }
}

/** Two connected FakeConns; the first is the initiator. */
export function connPair() {
  const a = new FakeConn(true);
  const b = new FakeConn(false);
  a.other = b;
  b.other = a;
  return [a, b];
}

/** A node: identity + store + swarm. */
export async function createNode(swarmOptions) {
  const identity = await createIdentity();
  const store = new Store(new MemoryBackend());
  await store.open();
  const swarm = new Swarm(store, identity, swarmOptions);
  return { identity, store, swarm };
}

/** Connect two nodes; `a` initiates. Returns [connOfA, connOfB]. */
export function link(a, b) {
  const [ca, cb] = connPair();
  a.swarm.add(ca);
  b.swarm.add(cb);
  return [ca, cb];
}

export const sameClock = (a, b) => JSON.stringify(sortKeys(a.store.clock())) === JSON.stringify(sortKeys(b.store.clock()));
const sortKeys = (o) => Object.fromEntries(Object.entries(o).sort(([x], [y]) => (x < y ? -1 : 1)));
