// A group's membership, as the members themselves keep it (docs/MESSAGING.md
// §4.5, §6.2). Pure functions over plain JSON: no store, no keys, no identity.
//
// An **epoch** is a membership generation:
//
//   { n, name, members: [{ root, devices: [device] }], admins: [root], at }
//
// §4.5 wrote a member's devices as `{ device, ik }`. As built a device is its
// log id alone, for one reason worth stating: the whole epoch has to fit in
// one frame's payload, and a frame is capped at 16 KB by §4. At 43 characters
// a messaging key per device is a third of the budget, and it buys nothing —
// the key is in that device's own `prekeys` message, which is where addressing
// reads it from anyway (sessions.js `targetsFor`), and reading it there means
// a rotated key is always the current one. What the epoch needs devices for is
// the **order** that gives each one its index in a vector clock (§6.3), and an
// id is enough for that.
//
// It lives only in the encrypted state of the conversation — who is in a group
// is never a public message — and it is a *whole* state rather than a change,
// because there is no server to replay a change log against. A member who
// receives an epoch has everything it needs to check it against the one it
// holds, which is what `authorize` below does.
//
// ---------------------------------------------------------------- who may do what
//
// The creator is the first admin; any member may add, only an admin may
// remove, admins may promote, anyone may leave (§6.2, and §21's open decision
// about adds). Those rules are checked by every member against the epoch it
// already holds, not by the proposer — a proposal is just a frame, and a frame
// is only as trustworthy as the log it sits in.
//
// ---------------------------------------------------------------- no total order
//
// Two members can change the membership at the same moment, and nothing can
// stop them (§20: "no epoch consistency guarantee"). Epochs are ordered by
// `(n, author id)`, and two proposals at one `n` are **merged**: union of the
// adds, and removals win over adds, because a removal is the safety-critical
// half — a member wrongly kept is worse than one wrongly dropped. The merge
// produces epoch `n+1`, which every member derives from the same two
// proposals and the same base, so they converge without talking about it.

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const B64URL_43 = /^[A-Za-z0-9_-]{43}$/;
const isId = (v) => typeof v === 'string' && B64URL_43.test(v);

/** §17: a group is at most this many people, on at most this many devices. */
export const MAX_MEMBERS = 64;
export const MAX_MEMBER_DEVICES = 128;
export const MAX_GROUP_NAME = 64;

/** §4.5: an epoch rolls on any membership change, and otherwise on these. */
export const EPOCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const EPOCH_MAX_FRAMES = 2000;

const isMemberRecord = (m) =>
  isPlainObject(m) &&
  Object.keys(m).length === 2 &&
  isId(m.root) &&
  Array.isArray(m.devices) &&
  m.devices.length >= 1 &&
  m.devices.length <= MAX_MEMBER_DEVICES &&
  m.devices.every(isId) &&
  new Set(m.devices).size === m.devices.length;

/**
 * An epoch exactly as it must arrive: nothing in it is believed beyond its
 * shape here, and `authorize` is what decides whether to adopt it.
 */
export function isEpoch(epoch) {
  if (!isPlainObject(epoch)) return false;
  const keys = Object.keys(epoch).sort();
  if (keys.join(',') !== 'admins,at,members,n,name') return false;
  if (!Number.isInteger(epoch.n) || epoch.n < 1 || epoch.n > 0xffffffff) return false;
  if (typeof epoch.name !== 'string' || epoch.name.length > MAX_GROUP_NAME) return false;
  if (!Number.isSafeInteger(epoch.at) || epoch.at < 0) return false;
  if (!Array.isArray(epoch.members) || epoch.members.length < 1 || epoch.members.length > MAX_MEMBERS) return false;
  if (!epoch.members.every(isMemberRecord)) return false;
  const roots = epoch.members.map((m) => m.root);
  if (new Set(roots).size !== roots.length) return false;
  if (epoch.members.reduce((n, m) => n + m.devices.length, 0) > MAX_MEMBER_DEVICES) return false;
  if (!Array.isArray(epoch.admins) || epoch.admins.length < 1 || epoch.admins.length > MAX_MEMBERS) return false;
  if (!epoch.admins.every((root) => isId(root) && roots.includes(root))) return false;
  if (new Set(epoch.admins).size !== epoch.admins.length) return false;
  return true;
}

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One canonical spelling of an epoch, so that two members who derive the same
 * membership derive byte-identical state: members sorted by root, each one's
 * devices by key, admins sorted.
 */
export function canonicalEpoch(epoch) {
  return {
    n: epoch.n,
    name: epoch.name,
    members: [...epoch.members]
      .sort((a, b) => byId(a.root, b.root))
      .map((m) => ({ root: m.root, devices: [...m.devices].sort(byId) })),
    admins: [...epoch.admins].sort(byId),
    at: epoch.at,
  };
}

export const memberRoots = (epoch) => epoch.members.map((m) => m.root);
export const isMember = (epoch, root) => epoch.members.some((m) => m.root === root);
export const isAdmin = (epoch, root) => epoch.admins.includes(root);

/**
 * Every member device of an epoch, in the order that gives each one its
 * **index**: what a vector clock names instead of a 43-character id (§6.3).
 * Canonical, so every member numbers them the same way.
 */
export function deviceIndex(epoch) {
  return canonicalEpoch(epoch).members.flatMap((m) => m.devices.map((device) => ({ root: m.root, device })));
}

const sameDevices = (a, b) => a.length === b.length && a.every((device, i) => device === b[i]);

/** True if two epochs describe the same group state, numbers aside. */
export function sameMembership(a, b) {
  const x = canonicalEpoch(a);
  const y = canonicalEpoch(b);
  return (
    x.name === y.name &&
    x.admins.join(',') === y.admins.join(',') &&
    x.members.length === y.members.length &&
    x.members.every((m, i) => m.root === y.members[i].root && sameDevices(m.devices, y.members[i].devices))
  );
}

/**
 * The next epoch: `prev` with these changes applied. `add` and `remove` are
 * member records and roots; `promote` are roots to make admins.
 */
export function nextEpoch(prev, { add = [], remove = [], promote = [], name = null, now = Date.now() } = {}) {
  const dropped = new Set(remove);
  const members = prev.members.filter((m) => !dropped.has(m.root));
  for (const member of add) {
    const at = members.findIndex((m) => m.root === member.root);
    if (at === -1) members.push(member);
    else members[at] = member;
  }
  const admins = [...new Set([...prev.admins, ...promote])].filter((root) => members.some((m) => m.root === root));
  return canonicalEpoch({
    n: prev.n + 1,
    name: name === null ? prev.name : name,
    members,
    // A group whose last admin leaves would have nobody who can remove
    // anybody, so the oldest remaining member takes it on. Picking by id keeps
    // every member's answer the same.
    admins: admins.length ? admins : members.slice(0, 1).map((m) => m.root),
    at: now,
  });
}

/** The first epoch of a group: its creator is its first admin (§6.2). */
export function firstEpoch({ name, members, creator, now = Date.now() }) {
  return canonicalEpoch({ n: 1, name, members, admins: [creator], at: now });
}

/**
 * Whether `by` was allowed to replace `prev` with `next`. Returns null when it
 * was, or a short reason — which the interface never shows, because a refused
 * epoch is a frame from someone who should not have sent it, not a failure of
 * the person reading it.
 *
 * `prev` is null when we hold no epoch for this group: an invitation. Then the
 * only questions are whether the proposer is in the group they are inviting us
 * to and whether we are, because there is nothing else to check it against.
 */
export function authorize(prev, next, by) {
  if (!isEpoch(next)) return 'malformed epoch';
  if (!isMember(next, by) && !prev) return 'proposed by someone outside the group';
  if (!prev) return null;
  if (next.n <= prev.n) return 'not newer';
  if (!isMember(prev, by)) return 'proposed by someone outside the group';
  // A gap: we missed an epoch, so there is no change to check — only that the
  // proposer is still in the group they are describing, and that we are.
  if (next.n > prev.n + 1) return isMember(next, by) ? null : 'proposed by someone who left';

  const before = new Set(memberRoots(prev));
  const after = new Set(memberRoots(next));
  const added = memberRoots(next).filter((root) => !before.has(root));
  const removed = memberRoots(prev).filter((root) => !after.has(root));
  const leaving = removed.length === 1 && removed[0] === by;
  if (removed.length && !leaving && !isAdmin(prev, by)) return 'only an admin may remove';
  if (added.length && !isMember(prev, by)) return 'only a member may add';
  // Losing admin rights without leaving the group is not a change anyone may
  // propose: there is no demote in §6.2, and allowing one by omission would
  // let a member quietly strip the group of its admins. Checked before the
  // promotion rule below, because an epoch that does both is refused for the
  // demotion whoever proposed it, admin or not.
  const demoted = prev.admins.filter((root) => after.has(root) && !next.admins.includes(root));
  if (demoted.length && !(leaving && demoted.length === 1 && demoted[0] === by)) return 'nobody may demote';
  const promoted = next.admins.filter((root) => !prev.admins.includes(root) && before.has(root));
  if (promoted.length && !isAdmin(prev, by)) return 'only an admin may promote';
  if (!isMember(next, by) && !leaving) return 'proposed by someone who left';
  return null;
}

/**
 * Merge two proposals that carry the same number (§6.2): union of the adds,
 * removals winning over adds, against the `base` both were derived from. The
 * result is numbered `n + 1`, so it replaces both.
 *
 * Without the base — we joined after it was pruned — the merge keeps only the
 * members both proposals agree on. That is removals winning with no adds to
 * union, which is the safe half of the rule and the one that cannot let a
 * removed member back in.
 */
export function merge(base, a, b, { now = Date.now() } = {}) {
  const rootsA = new Set(memberRoots(a));
  const rootsB = new Set(memberRoots(b));
  const records = new Map();
  for (const m of [...a.members, ...b.members]) if (!records.has(m.root)) records.set(m.root, m);

  let roots;
  if (base) {
    const inBase = new Set(memberRoots(base));
    const removed = new Set([...inBase].filter((root) => !rootsA.has(root) || !rootsB.has(root)));
    roots = [...new Set([...inBase, ...rootsA, ...rootsB])].filter((root) => !removed.has(root));
  } else {
    roots = [...rootsA].filter((root) => rootsB.has(root));
  }
  if (!roots.length) roots = [...rootsA].filter((root) => rootsB.has(root));

  const members = roots.map((root) => records.get(root)).filter(Boolean);
  const kept = new Set(members.map((m) => m.root));
  const admins = [...new Set([...a.admins, ...b.admins])].filter((root) => kept.has(root));
  return canonicalEpoch({
    n: Math.max(a.n, b.n) + 1,
    // Two names at once is a tie like any other: the one from the proposal
    // whose membership sorts first, so both sides pick the same.
    name: byId(a.name, b.name) <= 0 ? a.name : b.name,
    members,
    admins: admins.length ? admins : members.slice(0, 1).map((m) => m.root),
    at: now,
  });
}

/** Whether an epoch is due to roll on age or volume alone (§4.5). */
export const epochDue = (epoch, frames, now = Date.now()) =>
  now - epoch.at >= EPOCH_MAX_AGE_MS || frames >= EPOCH_MAX_FRAMES;
