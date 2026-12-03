// Decides which per-author rooms to be in (DESIGN.md §6) and keeps the
// network and the swarm in step with that choice.
//
// Priority, within a budget of rooms:
//   1. our own room, so followers can find us;
//   2. the profile being viewed right now;
//   3. followed authors, most recently active first (activity = their latest
//      message we hold, or when we followed them, whichever is later);
//   4. profiles viewed in the last few minutes ("on-demand" rooms).
// Authors past the budget still replicate through gossip from peers met
// elsewhere. A room that falls out of the set is left after a grace period, so
// quick unfollow/refollow or back-and-forth navigation doesn't churn.
//
// Rooms are per person (their root id, DESIGN.md §3.2); the logs we ask peers
// for (`setWanted`) include every device log of the people we want.
//
// Events: 'change' when the set of rooms or of wanted authors changes.

import { Emitter } from '../core/emitter.js';
import { isAuthorId } from '../core/feed.js';
import { linkDevices } from '../core/devices.js';
import { followsOf } from '../core/views.js';

export const DEFAULT_ROOM_BUDGET = 24;
const DEFAULT_GRACE_MS = 2 * 60_000;
const DEFAULT_LINGER_MS = 10 * 60_000;
const UPDATE_DELAY_MS = 100;

export { followsOf };

export class Rooms extends Emitter {
  #network;
  #swarm;
  #store;
  #me;
  #budget;
  #grace;
  #linger;
  #enabled;
  #viewing = null; // author whose profile is open
  #recent = new Map(); // author -> time their on-demand room expires
  #desired = new Map(); // author -> reason ('own' | 'viewing' | 'follow' | 'recent')
  #leaving = new Map(); // author -> timeout: out of the set, leaving after the grace period
  #timer = null;
  #expiryTimer = null;
  #unsubscribe = null;

  /**
   * @param {object}  options
   * @param {Network} options.network       joinRoom / leaveRoom
   * @param {Swarm}   [options.swarm]       setWanted
   * @param {Store}   options.store
   * @param {string}  options.me            our author id
   * @param {number}  [options.budget]      most rooms at once
   * @param {number}  [options.grace]       ms before leaving a room that is no longer wanted
   * @param {number}  [options.linger]      ms an on-demand room stays after leaving the profile
   * @param {boolean} [options.enabled]     false: join no rooms (privacy setting)
   */
  constructor({
    network,
    swarm = null,
    store,
    me,
    budget = DEFAULT_ROOM_BUDGET,
    grace = DEFAULT_GRACE_MS,
    linger = DEFAULT_LINGER_MS,
    enabled = true,
  }) {
    super();
    this.#network = network;
    this.#swarm = swarm;
    this.#store = store;
    this.#me = me;
    this.#budget = budget;
    this.#grace = grace;
    this.#linger = linger;
    this.#enabled = enabled;
  }

  start() {
    // Our own follows change the set; other authors' messages change activity.
    this.#unsubscribe = this.#store.on('message', () => this.#schedule());
    this.update();
    return this;
  }

  stop() {
    this.#unsubscribe?.();
    clearTimeout(this.#timer);
    clearTimeout(this.#expiryTimer);
    for (const timer of this.#leaving.values()) clearTimeout(timer);
    this.#leaving.clear();
  }

  get enabled() {
    return this.#enabled;
  }

  /** Turn rooms on or off. Off leaves every room at once. */
  setEnabled(on) {
    if (this.#enabled === on) return;
    this.#enabled = on;
    if (!on) {
      const joined = [...this.#desired.keys(), ...this.#leaving.keys()];
      this.#desired.clear();
      for (const author of joined) this.#leave(author);
    }
    this.update();
  }

  /** The profile on screen (null when none): its room is joined while viewed and a while after. */
  view(author) {
    const next = isAuthorId(author) && author !== this.#me ? author : null;
    if (next === this.#viewing) return;
    if (this.#viewing) this.#recent.set(this.#viewing, Date.now() + this.#linger);
    if (next) this.#recent.delete(next);
    this.#viewing = next;
    this.update();
  }

  /** Why we are in `author`'s room: 'own' | 'viewing' | 'follow' | 'recent', 'leaving', or null. */
  reason(author) {
    return this.#desired.get(author) ?? (this.#leaving.has(author) ? 'leaving' : null);
  }

  /** Recompute the set of rooms and apply it. */
  update() {
    clearTimeout(this.#timer);
    this.#timer = null;
    const now = Date.now();
    for (const [author, expires] of this.#recent) if (expires <= now) this.#recent.delete(author);

    const follows = followsOf(this.#store, this.#me);
    const links = linkDevices(this.#store);
    const lastTs = (log) => {
      const latest = this.#store.latest(log);
      return latest ? this.#store.get(latest.id)?.msg.ts ?? 0 : 0;
    };
    const activity = (author) => Math.max(follows.get(author) ?? 0, ...links.logsOf(author).map(lastTs));
    const people = new Set([this.#me, ...follows.keys()]);
    if (this.#viewing) people.add(this.#viewing);
    for (const author of this.#recent.keys()) people.add(author);
    const wanted = new Set([...people].flatMap((person) => links.logsOf(person)));

    const desired = new Map();
    if (this.#enabled) {
      const add = (author, reason) => desired.size < this.#budget && !desired.has(author) && desired.set(author, reason);
      add(this.#me, 'own');
      if (this.#viewing) add(this.#viewing, 'viewing');
      for (const author of [...follows.keys()].sort((a, b) => activity(b) - activity(a))) add(author, 'follow');
      for (const author of [...this.#recent.keys()].sort((a, b) => this.#recent.get(b) - this.#recent.get(a))) add(author, 'recent');
    }

    const before = [...this.#desired.keys()].join();
    for (const author of this.#desired.keys()) {
      if (!desired.has(author) && !this.#leaving.has(author)) {
        this.#leaving.set(author, setTimeout(() => this.#leave(author), this.#grace));
      }
    }
    for (const author of desired.keys()) {
      clearTimeout(this.#leaving.get(author));
      this.#leaving.delete(author);
      this.#network.joinRoom(author);
    }
    const changed = before !== [...desired.keys()].join();
    this.#desired = desired;
    this.#swarm?.setWanted(wanted);

    clearTimeout(this.#expiryTimer);
    if (this.#recent.size) {
      const next = Math.min(...this.#recent.values());
      this.#expiryTimer = setTimeout(() => this.update(), Math.max(0, next - now) + 10);
    }
    if (changed) this.emit('change');
  }

  #schedule() {
    this.#timer ??= setTimeout(() => this.update(), UPDATE_DELAY_MS);
  }

  #leave(author) {
    clearTimeout(this.#leaving.get(author));
    this.#leaving.delete(author);
    if (!this.#desired.has(author)) this.#network.leaveRoom(author);
    this.emit('change');
  }
}
