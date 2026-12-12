// Group conversations: epochs, sender chains, and the membership changes that
// roll them (docs/MESSAGING.md §4.5, §6.2 — stage C).
//
// ---------------------------------------------------------------- the shape of it
//
// Full MLS wants a delivery service that gives every member the same order.
// There isn't one and building one would be building a server, so a group is
// **sender keys, per epoch**:
//
//   - an **epoch** is a membership generation (epochs.js), and it lives only
//     in the conversation's encrypted state: who is in a group is not public;
//   - in an epoch, each member device holds one **sender chain**, which it
//     distributes once to every other member device **over the pairwise
//     sessions of stage B** (sessions.js). That is the only path it may take:
//     sending an epoch's keys under the previous epoch's keys would hand the
//     new epoch to anyone who had compromised the old one, and post-compromise
//     security is the whole reason epochs roll;
//   - a frame is encrypted once under a message key from the sender's own
//     chain, so a group of sixty costs the same per message as a 1:1;
//   - forward secrecy within an epoch comes from the chain, post-compromise
//     security from the next epoch.
//
// **Every member distributes its own chain for an epoch it adopts, once.** So
// a membership change is one frame from its proposer and one from each member
// that adopts it, and the group converges with nobody coordinating. A member
// whose chain never arrived asks for it by number, and the member whose chain
// it is answers — not just any member, which is what §4.5 proposed: forwarding
// another member's chain would mean handing over the position *we* have
// reached, which is neither what the asker needs nor ours to give.
//
// ---------------------------------------------------------------- who may do what
//
// The rules are in epochs.js `authorize`, and every member checks them for
// itself. Two things make that enough, and both are structural rather than
// cryptographic:
//
//   - **a frame is a message in its sender's own signed log**, so a member
//     holding everyone's chain keys still cannot write as anyone else (§4.5).
//     What stops it here is `openFrame` trying only the chain of the device
//     that wrote the log, and chat.js checking `from` against that log's
//     person after decryption;
//   - **a member cannot show two different transcripts**, because that means
//     two messages at one `seq` in one log, which every holder detects (§4).
//
// ---------------------------------------------------------------- what is not here
//
// Groups ride the public log, exactly as stage B's 1:1 frames do: a frame is a
// `chat` message in its sender's own log, and delivery comes out of ordinary
// replication. Strands and conversation rooms — the other half of stage C,
// which takes chat off the public log (§3.2, §7) — are not built. The envelope
// does not care (§3.3), so they can land later without touching any of this.

import { Emitter } from './emitter.js';
import { b64url, fromB64url, randomBytes } from './encoding.js';
import { gcmDecrypt, gcmEncrypt } from './crypto.js';
import { ChatError, MAX_PAYLOAD_BYTES, controlPayloadOf, isControlPayload, openContent, plaintextOf, sealContent } from './chat.js';
import { bundlesOf } from './sessions.js';
import {
  MAX_GROUP_NAME,
  MAX_MEMBERS,
  MAX_MEMBER_DEVICES,
  authorize,
  canonicalEpoch,
  deviceIndex,
  epochDue,
  firstEpoch,
  isAdmin,
  isEpoch,
  isMember,
  memberRoots,
  merge,
  nextEpoch,
  sameMembership,
} from './epochs.js';
import { chainId, freshWindow, newGroupId, receiveOnChain, sendOnChain, startReceiveChain, startSenderChain } from './ratchet.js';

export const STATE_VERSION = 1;

/**
 * Chains kept for epochs that have passed. One: the epoch before the current
 * one, so that a frame written just before a membership change still opens.
 * Anything older is dropped, which is what makes a rolled epoch mean something.
 */
export const KEPT_EPOCHS = 1;

/**
 * Keys kept aside across a whole group, for frames that have not arrived.
 * ratchet.js caps each chain on its own (§17: 2000); this caps their sum,
 * because a group has one chain per member device and a hundred chains at the
 * per-chain cap is more than a browser profile should be asked to hold.
 */
export const GROUP_SKIPPED_TOTAL = 4000;

export class Groups extends Emitter {
  #backend;
  #store;
  #identity;
  #sessions;
  #groups = new Map(); // group id -> record
  #chains = new Map(); // chain id -> chain state
  #windows = new Map(); // chain id -> the tag window of a receiving chain
  #asked = new Set(); // `${group}/${epoch}/${person}`: a chain already asked for, once
  #dirtyGroups = new Set();
  #dirtyChains = new Set();
  #view = null;

  /**
   * @param {object}   options
   * @param {object}   options.backend
   * @param {Store}    options.store
   * @param {object}   options.identity
   * @param {Sessions} options.sessions  the pairwise ratchet: how an epoch's
   *   keys travel, and so what a group cannot work without.
   */
  constructor({ backend, store, identity, sessions }) {
    super();
    this.#backend = backend;
    this.#store = store;
    this.#identity = identity;
    this.#sessions = sessions;
  }

  async open() {
    for (const record of await this.#backend.loadGroups()) if (isGroupRecord(record)) this.#groups.set(record.id, record);
    // A chain from a newer build is left where it is rather than read, as a
    // session is (sessions.js): misreading one means encrypting under a key
    // somebody else has already used.
    for (const chain of await this.#backend.loadGroupChains()) if (chain?.v === STATE_VERSION && chain.id) this.#chains.set(chain.id, chain);
    return this;
  }

  // ------------------------------------------------------------ reads

  /** Every group this device is in, newest epoch first. Rebuilt when something changes. */
  list() {
    if (!this.#view) this.#view = [...this.#groups.values()].filter((group) => !group.left).map((group) => this.#viewOf(group));
    return this.#view;
  }

  /** One group as the interface sees it, or null for an id that is not one. */
  get(id) {
    const group = this.#groups.get(id);
    return group && !group.left ? this.#viewOf(group) : null;
  }

  /**
   * One group **including one we have left**, or null for an id that is not a
   * group at all. What a removal or a departure leaves behind is the history
   * (§6.2, §20), and something has to say that those messages were a group's:
   * without this the conversation they belong to reads as a 1:1 with a group
   * id for a partner. `get` stays the narrower question — a group we are in —
   * because that is what deciding whether to write to it asks.
   */
  view(id) {
    const group = this.#groups.get(id);
    return group ? this.#viewOf(group) : null;
  }

  /** True if this id names a group we are in: what tells a group conversation from a 1:1. */
  has(id) {
    return Boolean(this.#groups.get(id)?.left === false);
  }

  /**
   * The logs every group we are in depends on: a frame is a message in its
   * sender's own log, so a group only arrives if its members' logs do
   * (chats.js `partners`, rooms.js `converse`).
   */
  memberLogs() {
    const logs = new Set();
    for (const group of this.#groups.values()) {
      if (group.left) continue;
      for (const root of memberRoots(group.epoch)) if (root !== this.#identity.id) logs.add(root);
    }
    return logs;
  }

  #viewOf(group) {
    const epoch = group.epoch;
    return Object.freeze({
      id: group.id,
      name: epoch.name,
      epoch: epoch.n,
      epochAt: epoch.at,
      members: memberRoots(epoch),
      admins: [...epoch.admins],
      devices: deviceIndex(epoch).length,
      creator: group.creator,
      invitedBy: group.invitedBy,
      // A concurrent change was merged by the rule of §6.2 rather than agreed:
      // the interface says so instead of hiding it.
      merged: group.merged,
      // A group we have left, or were removed from. Its history is still ours
      // and its next frame is not: `isMember` is the question the interface
      // asks before offering a composer, so it answers for both at once.
      left: group.left,
      isAdmin: !group.left && isAdmin(epoch, this.#identity.id),
      isMember: !group.left && isMember(epoch, this.#identity.id),
      joinedAt: group.joinedAt,
    });
  }

  // ------------------------------------------------------------ membership

  /**
   * Make a group and invite `members` (people, by root id). We are its creator
   * and its first admin (§6.2).
   */
  async create({ name = '', members = [] } = {}) {
    const title = String(name).trim();
    if (!title || title.length > MAX_GROUP_NAME) throw new ChatError('a group needs a name', 'chat.groupName', { max: MAX_GROUP_NAME });
    const people = [...new Set(members)].filter((root) => root !== this.#identity.id);
    if (!people.length) throw new ChatError('a group needs someone in it', 'chat.groupEmpty');
    const records = [this.#memberRecord(this.#identity.id), ...people.map((root) => this.#memberRecord(root))];
    const missing = records.find((record) => !record.devices.length);
    if (missing) throw new ChatError('no device to encrypt to', 'chat.noDevice', { id: missing.root });
    const { id } = await newGroupId(this.#identity.id);
    const epoch = firstEpoch({ name: title, members: records, creator: this.#identity.id });
    this.#checkFits(epoch);
    const group = {
      v: STATE_VERSION,
      id,
      creator: this.#identity.id,
      epoch,
      base: null,
      by: this.#identity.id,
      invitedBy: null,
      distributed: 0,
      merged: null,
      left: false,
      joinedAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.#groups.set(id, group);
    this.#touch(group);
    await this.#distribute(group);
    await this.#flush();
    return this.get(id);
  }

  /** Add someone. Any member may (§6.2, and §21's open decision). */
  async invite(id, person) {
    return this.#change(id, (group) => {
      if (isMember(group.epoch, person)) return null;
      const record = this.#memberRecord(person);
      if (!record.devices.length) throw new ChatError('no device to encrypt to', 'chat.noDevice', { id: person });
      if (memberRoots(group.epoch).length >= MAX_MEMBERS) throw new ChatError('this group is full', 'chat.groupFull');
      return { add: [record] };
    });
  }

  /**
   * Remove someone. Only an admin may (§6.2). The next epoch is one they have
   * no chain in, and the member who had it keeps everything it already read:
   * nothing can change that (§20).
   */
  async remove(id, person) {
    return this.#change(id, (group) => {
      if (!isMember(group.epoch, person)) return null;
      if (person === this.#identity.id) throw new ChatError('leave the group instead', 'chat.leaveInstead');
      if (!isAdmin(group.epoch, this.#identity.id)) throw new ChatError('only an admin may remove', 'chat.notAdmin');
      return { remove: [person] };
    });
  }

  /** Make someone an admin. Admins may promote; there is no demote (§6.2). */
  async promote(id, person) {
    return this.#change(id, (group) => {
      if (!isMember(group.epoch, person)) throw new ChatError('they are not in this group', 'chat.notInGroup', { id: person });
      if (isAdmin(group.epoch, person)) return null;
      if (!isAdmin(group.epoch, this.#identity.id)) throw new ChatError('only an admin may promote', 'chat.notAdmin');
      return { promote: [person] };
    });
  }

  /** Rename a group. A rename rolls the epoch, which costs one frame and re-keys. */
  async rename(id, name) {
    const title = String(name).trim();
    if (!title || title.length > MAX_GROUP_NAME) throw new ChatError('a group needs a name', 'chat.groupName', { max: MAX_GROUP_NAME });
    return this.#change(id, (group) => (group.epoch.name === title ? null : { name: title }));
  }

  /**
   * Roll the epoch without changing who is in it: a re-key (§4.5). It is what
   * keeps a sender chain from running forever, and what gives a group nobody
   * ever changes its post-compromise security anyway.
   *
   * Any member may, and none of them has to coordinate: two members rolling at
   * once propose the same membership under the same number, which
   * `sameMembership` recognises, so neither proposal has to win and no merge is
   * involved. Called from `seal` when `epochDue` says so.
   */
  async #roll(id, { refresh = false } = {}) {
    const group = this.#groups.get(id);
    if (!group || group.left || !isMember(group.epoch, this.#identity.id)) return false;
    // `refresh` replaces our own member record with what the store says now,
    // which is how a device of ours that has been removed leaves the epoch as
    // well as losing the keys. `nextEpoch` replaces the record for a root it
    // already holds, so to every other member this is a change they are
    // allowed to adopt and not an add (epochs.js `authorize`).
    //
    // A record with no devices in it is not a member record at all (epochs.js),
    // so if the store cannot currently name one device of ours the roll goes
    // ahead without the refresh: re-keying is the part that matters, and an
    // epoch nobody would accept is worse than a stale device id in one.
    const mine = refresh ? this.#memberRecord(this.#identity.id) : null;
    const epoch = nextEpoch(group.epoch, mine?.devices.length ? { add: [mine] } : {});
    this.#checkFits(epoch);
    await this.#announce(group, epoch);
    await this.#flush();
    return true;
  }

  /**
   * Roll every group this device is in, with our own member record read from
   * the store again. This is what removing a device of our own has to do
   * (§12): the removed device holds this epoch's sender chains, and only a new
   * epoch takes them away from it — rolling is the post-compromise security
   * epochs exist for, applied to a device that is no longer part of us.
   *
   * Refreshing the record is the other half: the removed device's id would
   * otherwise stay in the membership, holding a clock index for a device
   * nothing will ever be addressed to again.
   *
   * @returns {Promise<number>} groups rolled.
   */
  async rekeyAll() {
    let rolled = 0;
    for (const id of [...this.#groups.keys()]) if (await this.#roll(id, { refresh: true })) rolled++;
    return rolled;
  }

  /**
   * Leave. The epoch we propose is the one without us, so the others re-key
   * without ever being told to; what we already received, we keep (§6.2).
   */
  async leave(id) {
    const group = this.#require(id);
    const others = memberRoots(group.epoch).filter((root) => root !== this.#identity.id);
    // The last member out takes the group with them: an epoch with nobody in it
    // is not an epoch (epochs.js), and there is nobody left to tell.
    if (!others.length) {
      const left = { ...group, by: this.#identity.id, left: true, updatedAt: Date.now() };
      this.#groups.set(id, left);
      this.#touch(left);
      await this.#dropChains((chain) => chain.g === id);
      await this.#flush();
      return;
    }
    // The epoch without us is announced, which is also what marks us out of the
    // group and drops our chains (#announce): the others re-key without ever
    // being told to, and what we already received, we keep (§6.2).
    await this.#announce(group, nextEpoch(group.epoch, { remove: [this.#identity.id] }));
    await this.#flush();
  }

  /** Forget a group entirely: it leaves the list and its chains go with it. */
  async forget(id) {
    const group = this.#groups.get(id);
    if (!group) return;
    if (!group.left) await this.leave(id);
    this.#groups.delete(id);
    this.#dirtyGroups.delete(id);
    await this.#backend.deleteGroups([id]);
    await this.#dropChains((chain) => chain.g === id);
    this.#invalidate();
  }

  /** Apply a membership change, announce it, and distribute our chain for it. */
  async #change(id, plan) {
    const group = this.#require(id);
    const changes = plan(group);
    if (!changes) return this.get(id);
    const epoch = nextEpoch(group.epoch, changes);
    this.#checkFits(epoch);
    await this.#announce(group, epoch);
    await this.#flush();
    return this.get(id);
  }

  /** Adopt an epoch we are proposing ourselves, then tell everyone in it. */
  async #announce(group, epoch, { merged = null } = {}) {
    // An epoch we propose can still be one we are not in: we are leaving, or a
    // merge removed us because somebody removed us concurrently with whatever
    // we were doing. Either way the group goes from the list and its chains go
    // with it — being the one who derived the epoch is no reason to stay in a
    // group it leaves us out of.
    const out = !isMember(epoch, this.#identity.id);
    const adopted = {
      ...group,
      epoch,
      base: group.epoch,
      by: this.#identity.id,
      merged,
      distributed: 0,
      left: out,
      updatedAt: Date.now(),
    };
    this.#groups.set(group.id, adopted);
    this.#touch(adopted);
    await this.#prune(adopted);
    if (!out) await this.#distribute(adopted);
    else await this.#distributeTo(adopted, memberRoots(epoch), null);
    // Whoever this epoch leaves out is told about it too, with no chain key in
    // the frame. A removal is not a secret from the person removed, and if they
    // were not told their interface would go on offering a group whose next
    // frame they cannot read. Only the proposer sends this: the others have
    // nothing to add, and the removed member has no reason to hear it twice.
    const gone = memberRoots(group.epoch).filter((root) => !isMember(epoch, root));
    if (gone.length) await this.#distributeTo(adopted, gone, null);
    if (out) await this.#dropChains((chain) => chain.g === group.id);
    return adopted;
  }

  /** What a member record for `person` is right now: their devices that can be written to. */
  #memberRecord(person) {
    const devices = bundlesOf(this.#store, person).map((bundle) => bundle.device);
    return { root: person, devices: devices.slice(0, MAX_MEMBER_DEVICES) };
  }

  /**
   * An epoch has to fit in one frame, because that is how it travels: a 16 KB
   * message (§4), a 9000-byte payload (§5). That — not §17's 64 members — is
   * the binding limit on how large a group can be, and a change that would
   * cross it is refused here rather than silently not arriving.
   */
  #checkFits(epoch) {
    const payload = controlPayloadOf({
      from: this.#identity.id,
      g: this.#identity.id, // the same length as any group id
      kind: 'keys',
      epoch,
      ck: b64url(new Uint8Array(32)),
    });
    try {
      if (plaintextOf(payload).length > MAX_PAYLOAD_BYTES) throw new RangeError('too large');
    } catch {
      throw new ChatError('this group is full', 'chat.groupFull');
    }
  }

  // ------------------------------------------------------------ distribution

  /** Distribute our chain for the current epoch, once per epoch. */
  async #distribute(group) {
    if (group.distributed >= group.epoch.n) return;
    const others = memberRoots(group.epoch).filter((root) => root !== this.#identity.id);
    const chain = await this.#ownChain(group);
    const sent = await this.#distributeTo(group, others, chain.ck0);
    if (!sent) return;
    const marked = { ...this.#groups.get(group.id), distributed: group.epoch.n, updatedAt: Date.now() };
    this.#groups.set(group.id, marked);
    this.#touch(marked);
  }

  /**
   * The `keys` frame: a whole epoch and, when we have one in it, our chain key
   * for it. It goes over the pairwise sessions, which is what gives an epoch
   * roll its post-compromise security.
   *
   * `ck` is null for an epoch we are not in — one we are leaving, or one we are
   * telling a removed member about — and then the frame carries no key at all
   * rather than a useless one: a receiver that is sent no key keeps no chain.
   */
  async #distributeTo(group, people, ck) {
    const others = people.filter((root) => root !== this.#identity.id);
    if (!others.length) return false;
    const payload = controlPayloadOf({
      from: this.#identity.id,
      g: group.id,
      kind: 'keys',
      epoch: group.epoch,
      ck,
    });
    const bodies = await this.#sessions.sealMany(others, plaintextOf(payload));
    for (const body of bodies) await this.#store.publish(this.#identity, 'chat', body);
    return bodies.length > 0;
  }

  /** Ask one member to send its chain for an epoch again (§4.5). */
  async #request(group, person, e) {
    const payload = controlPayloadOf({ from: this.#identity.id, g: group.id, kind: 'epoch', e });
    const bodies = await this.#sessions.sealMany([person], plaintextOf(payload));
    for (const body of bodies) await this.#store.publish(this.#identity, 'chat', body);
  }

  // ------------------------------------------------------------ control frames

  /**
   * A control frame that opened on a pairwise session (chats.js). `person` is
   * who wrote it — checked against the frame's own log before we get here, so
   * it is as good as a signature.
   *
   * Everything this does is idempotent: the same frame twice changes nothing,
   * which matters because every member of an epoch sends one of these and they
   * all describe the same state.
   */
  async onControl(payload, { author, person }) {
    if (!isControlPayload(payload) || payload.from !== person) return false;
    const changed = payload.kind === 'keys' ? await this.#onKeys(payload, { author, person }) : await this.#onRequest(payload, { person });
    if (changed) await this.#flush();
    return changed;
  }

  async #onKeys(payload, { author, person }) {
    const held = this.#groups.get(payload.g);
    const epoch = canonicalEpoch(payload.epoch);
    if (!isEpoch(epoch)) return false;

    // An invitation: a group we hold nothing of, or one we had left and have
    // been asked back into. Either way the only checks available are that the
    // proposer is in the group they describe and that we are too (§6.2).
    if (!held || held.left) {
      if (held && epoch.n <= held.epoch.n) return false;
      if (!isMember(epoch, this.#identity.id)) return false;
      if (authorize(null, epoch, person)) return false;
      const joined = {
        v: STATE_VERSION,
        id: payload.g,
        creator: held?.creator ?? person,
        epoch,
        base: null,
        by: person,
        invitedBy: person,
        distributed: 0,
        merged: null,
        left: false,
        joinedAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.#groups.set(joined.id, joined);
      this.#touch(joined);
      await this.#keepChain(joined, epoch, { author, person, ck: payload.ck });
      await this.#distribute(this.#groups.get(joined.id));
      return true;
    }

    if (!isMember(epoch, person) && !isMember(held.epoch, person)) return false;

    // Their chain for an epoch we hold, or held until recently: keep it, so
    // their frames open whether or not the epoch state is news.
    const kept = await this.#keepChain(held, epoch, { author, person, ck: payload.ck });

    if (epoch.n < held.epoch.n) return kept;
    if (epoch.n === held.epoch.n) {
      if (sameMembership(epoch, held.epoch)) return kept;
      // Two changes at one number, which no order can settle: merge them by
      // §6.2's rule — union of the adds, removals winning — and let the result
      // be epoch n+1. Every member merges the same two proposals against the
      // same base, so they converge without agreeing on anything.
      //
      // Two conditions, and both are load-bearing:
      //
      //   - we must hold the base both proposals were derived from. Merging
      //     without it keeps only what the two agree on (epochs.js `merge`),
      //     and to a member who joined at one of these very epochs an add it
      //     has not heard of is indistinguishable from a removal — so it would
      //     merge itself, or whoever else was just added, straight out again;
      //   - the proposal must be one its sender was allowed to make *against
      //     that base*. Without the check a member who may not remove anyone
      //     could still have their removals merged in by everybody else, which
      //     would make the merge a way around `authorize` rather than a way of
      //     settling two legitimate changes.
      //
      // When either fails nothing is adopted: we keep the epoch we hold and
      // wait, and whichever merge the authorized members converge on reaches us
      // as an ordinary newer epoch below.
      if (!held.base || held.base.n !== epoch.n - 1) return kept;
      if (authorize(held.base, epoch, person)) return kept;
      const merged = merge(held.base, held.epoch, epoch);
      await this.#announce(held, merged, { merged: merged.n });
      return true;
    }

    // A newer epoch: adopt it if they were allowed to propose it.
    if (authorize(held.epoch, epoch, person)) return kept;
    const adopted = {
      ...held,
      epoch,
      base: held.epoch,
      by: person,
      merged: null,
      distributed: 0,
      left: !isMember(epoch, this.#identity.id),
      updatedAt: Date.now(),
    };
    this.#groups.set(adopted.id, adopted);
    this.#touch(adopted);
    await this.#prune(adopted);
    if (!adopted.left) await this.#distribute(adopted);
    return true;
  }

  /** Somebody missed our chain for an epoch. Only ours is ours to resend. */
  async #onRequest(payload, { person }) {
    const group = this.#groups.get(payload.g);
    if (!group || group.left || !isMember(group.epoch, person)) return false;
    if (payload.e !== group.epoch.n) return false;
    const chain = this.#chains.get(chainId(group.id, group.epoch.n, this.#identity.author));
    if (!chain?.ck0) return false;
    await this.#distributeTo(group, [person], chain.ck0);
    return false; // nothing about this device's own state changed
  }

  /** Keep another member device's chain for an epoch, if it is one we care about. */
  async #keepChain(group, epoch, { author, person, ck }) {
    if (!ck) return false; // a frame from someone with no chain in the epoch it describes
    const current = this.#groups.get(group.id)?.epoch ?? group.epoch;
    if (epoch.n < current.n - KEPT_EPOCHS) return false;
    if (author === this.#identity.author) return false; // our own chain, which we already hold
    const id = chainId(group.id, epoch.n, author);
    if (this.#chains.get(id)) return false; // keys are distributed once per epoch
    const chain = await startReceiveChain({ g: group.id, e: epoch.n, root: person, device: author, ck });
    this.#chains.set(id, chain);
    this.#dirtyChains.add(id);
    return true;
  }

  /** Our own sender chain for the current epoch, started if there is none. */
  async #ownChain(group) {
    const id = chainId(group.id, group.epoch.n, this.#identity.author);
    let chain = this.#chains.get(id);
    if (!chain) {
      chain = await startSenderChain({ g: group.id, e: group.epoch.n, root: this.#identity.id, device: this.#identity.author });
      this.#chains.set(id, chain);
      this.#dirtyChains.add(id);
    }
    return chain;
  }

  // ------------------------------------------------------------ writing

  /**
   * The body of a `chat` message carrying `plaintext` to a group: one key
   * entry, whose tag and wrapping key come from our chain for the current
   * epoch, and the payload encrypted once under a content key (§5).
   *
   * @returns {Promise<{ body: { k, c }, e: number, n: number }>}
   */
  async seal(id, plaintext) {
    const group = this.#require(id);
    if (!isMember(group.epoch, this.#identity.id)) throw new ChatError('not in this group', 'chat.notMember');
    const chain = await this.#ownChain(group);
    const sent = await sendOnChain(chain);
    this.#chains.set(chain.id, sent.chain);
    this.#dirtyChains.add(chain.id);
    const contentKey = randomBytes(32);
    const c = b64url(await sealContent(contentKey, plaintext));
    const w = b64url(await gcmEncrypt(fromB64url(sent.mk), fromB64url(sent.nonce), contentKey, fromB64url(chain.ad)));
    // The chain is written before the caller publishes the frame: a chain that
    // came back one step behind what we have sent would reuse a message key.
    await this.#flush();
    // Distributing after the first frame rather than before it costs nothing
    // and means a group whose keys went out before a member's bundle arrived
    // tries again when there is something to say.
    await this.#distribute(this.#groups.get(id));
    // An epoch rolls on age and on volume as well as on a membership change
    // (§4.5). `sent.n` counts this device's own frames in the epoch rather than
    // the group's, which can only undercount, so a group errs towards rolling
    // late rather than re-keying a conversation that has barely started.
    if (epochDue(group.epoch, sent.n)) await this.#roll(id);
    return { body: { k: [{ t: sent.tag, h: sent.h, w }], c }, e: chain.e, n: sent.n };
  }

  /** The device order of a group's current epoch: what a clock's indices mean. */
  indexOf(id) {
    const group = this.#groups.get(id);
    return group ? deviceIndex(group.epoch) : [];
  }

  /** The epoch a group is in, or 0 for one we are not in: what a new frame is written under. */
  epochOf(id) {
    return this.#groups.get(id)?.epoch.n ?? 0;
  }

  /** The device order of one epoch of a group, for a clock that arrived in it. */
  indexAt(id, e) {
    const group = this.#groups.get(id);
    if (!group) return [];
    if (group.epoch.n === e) return deviceIndex(group.epoch);
    if (group.base?.n === e) return deviceIndex(group.base);
    return [];
  }

  // ------------------------------------------------------------ reading

  /**
   * Try to open a `chat` body against the sender chains of the device that
   * wrote it. Cheap by construction: only chains belonging to that device are
   * tried, and within a chain the lookup tag says which message it is, so a
   * frame from a group we are not in costs a map lookup per chain we hold with
   * its author — which is normally none at all.
   *
   * @returns {Promise<{ status: 'opened', plaintext, g, e, n } | { status: 'notOurs' }>}
   */
  async openFrame(entry, { author, person }) {
    const mine = [...this.#chains.values()].filter((chain) => chain.t === 'recv' && chain.device === author);
    if (!mine.length) return { status: 'notOurs' };
    const body = entry.msg.body;
    for (const deep of [false, true]) {
      for (const chain of mine) {
        // The chain says which person wrote it, and the log says which person
        // owns the log. A frame where they disagree is not this chain's.
        if (chain.root !== person) continue;
        if (this.#groups.get(chain.g)?.left) continue;
        for (const item of body.k) {
          const read = await receiveOnChain(chain, item, { window: this.#window(chain), deep });
          if (!read) continue;
          const opened = await this.#finish(read, item, body);
          return opened ? { status: 'opened', plaintext: opened, g: chain.g, e: chain.e, n: read.n } : { status: 'notOurs' };
        }
      }
    }
    return { status: 'notOurs' };
  }

  /** Commit the chain the frame advanced, then unwrap the content key and the payload. */
  async #finish(read, item, body) {
    const ad = fromB64url(read.state.ad);
    let plaintext = null;
    try {
      const contentKey = await gcmDecrypt(fromB64url(read.mk), fromB64url(read.nonce), fromB64url(item.w), ad);
      plaintext = await openContent(contentKey, fromB64url(body.c));
    } catch {
      plaintext = null; // ours, and not what it claims to be
    }
    // Either way the message key is spent: that is what single use means, and
    // re-deriving it to try again is what forward secrecy forbids.
    this.#chains.set(read.state.id, read.state);
    this.#dirtyChains.add(read.state.id);
    this.#windows.delete(read.state.id);
    await this.#budget(read.state.g);
    await this.#flush();
    return plaintext;
  }

  /**
   * The tag window of one receiving chain, kept until the chain moves. A group
   * holds a chain per member device, so what keeps this affordable is that
   * only the chains of the device that wrote the frame are ever touched: the
   * tags of a chain are derived once per position and then reused, not derived
   * again for every frame that is not ours.
   */
  #window(chain) {
    let window = this.#windows.get(chain.id);
    if (!window || window.from !== chain.nr) {
      window = freshWindow(chain);
      this.#windows.set(chain.id, window);
    }
    return window;
  }

  /** Keep the group's skipped keys inside their budget, oldest first. */
  async #budget(g) {
    const chains = [...this.#chains.values()].filter((chain) => chain.g === g && chain.skipped?.length);
    let total = chains.reduce((n, chain) => n + chain.skipped.length, 0);
    if (total <= GROUP_SKIPPED_TOTAL) return;
    const oldest = chains.sort((a, b) => (a.skipped[0]?.at ?? 0) - (b.skipped[0]?.at ?? 0));
    for (const chain of oldest) {
      if (total <= GROUP_SKIPPED_TOTAL) break;
      const drop = Math.min(chain.skipped.length, total - GROUP_SKIPPED_TOTAL);
      const trimmed = { ...chain, skipped: chain.skipped.slice(drop) };
      this.#chains.set(chain.id, trimmed);
      this.#dirtyChains.add(chain.id);
      total -= drop;
    }
  }

  // ------------------------------------------------------------ gaps

  /**
   * Ask for a chain we never received, from each member whose chain we hold
   * none of. Called by chats.js when the clocks say somebody has read frames we
   * do not hold (§6.3): a group whose keys went out while our prekey bundle had
   * not reached the sender is exactly the case nothing else repairs, because a
   * member distributes its chain once per epoch and has no way to know the
   * frame never arrived.
   *
   * Each member is asked at most once per epoch — a request costs a frame, and
   * a member that does not answer will not answer the tenth time either. The
   * record is in memory, so a restart is also a fresh chance to ask.
   */
  async catchUp(id) {
    const group = this.#groups.get(id);
    if (!group || group.left) return;
    const asked = new Set();
    for (const { root, device } of deviceIndex(group.epoch)) {
      if (device === this.#identity.author || root === this.#identity.id) continue;
      if (this.#chains.get(chainId(id, group.epoch.n, device))) continue;
      if (asked.has(root)) continue;
      asked.add(root);
      const once = `${id}/${group.epoch.n}/${root}`;
      if (this.#asked.has(once)) continue;
      this.#asked.add(once);
      await this.#request(group, root, group.epoch.n);
    }
  }

  // ------------------------------------------------------------ internals

  #require(id) {
    const group = this.#groups.get(id);
    if (!group || group.left) throw new ChatError('not in this group', 'chat.notMember');
    return group;
  }

  /** Drop the chains of epochs too old to be worth keeping (§4.5: a roll means something). */
  async #prune(group) {
    const floor = group.epoch.n - KEPT_EPOCHS;
    await this.#dropChains((chain) => chain.g === group.id && chain.e < floor);
  }

  async #dropChains(matches) {
    const ids = [...this.#chains.values()].filter(matches).map((chain) => chain.id);
    for (const id of ids) {
      this.#chains.delete(id);
      this.#windows.delete(id);
      this.#dirtyChains.delete(id);
    }
    if (ids.length) await this.#backend.deleteGroupChains(ids);
  }

  #touch(group) {
    this.#dirtyGroups.add(group.id);
    this.#invalidate();
  }

  async #flush() {
    const groups = [...this.#dirtyGroups].map((id) => this.#groups.get(id)).filter(Boolean);
    const chains = [...this.#dirtyChains].map((id) => this.#chains.get(id)).filter(Boolean);
    this.#dirtyGroups.clear();
    this.#dirtyChains.clear();
    if (chains.length) await this.#backend.putGroupChains(chains);
    if (groups.length) await this.#backend.putGroups(groups);
  }

  #invalidate() {
    this.#view = null;
    this.emit('change');
  }

  /** What a backup carries: membership, never a chain (§9). */
  exportGroups() {
    return [...this.#groups.values()].map((group) => ({ ...group, distributed: 0 }));
  }

  /**
   * Merge a backup's groups into this device's. A group we already hold keeps
   * the epoch it holds unless the backup's is newer, and no chain comes back —
   * a restored device re-handshakes and is sent the current keys again, exactly
   * as §9 requires of a 1:1 session.
   */
  async importGroups(groups) {
    let added = 0;
    for (const record of groups ?? []) {
      if (!isGroupRecord(record)) continue;
      const held = this.#groups.get(record.id);
      if (held && held.epoch.n >= record.epoch.n) continue;
      this.#groups.set(record.id, { ...record, distributed: 0 });
      this.#dirtyGroups.add(record.id);
      added++;
    }
    if (added) {
      await this.#flush();
      this.#invalidate();
    }
    return added;
  }

  /** How many sender chains this device holds: what a group costs in state. */
  get chainCount() {
    return this.#chains.size;
  }
}

/**
 * A group record as this service writes one. Checked when it comes back from a
 * backup, which is a file the person chose and a password they typed, but not
 * therefore a file this code wrote.
 */
export function isGroupRecord(record) {
  return (
    record !== null &&
    typeof record === 'object' &&
    record.v === STATE_VERSION &&
    typeof record.id === 'string' &&
    isEpoch(record.epoch) &&
    (record.base === null || isEpoch(record.base)) &&
    typeof record.left === 'boolean' &&
    Number.isSafeInteger(record.joinedAt)
  );
}
