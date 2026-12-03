// Derived state, computed from the logs in a store (DESIGN.md §2, "Views").
//
// Everything is per person, not per log: a person's linked devices write logs
// of their own (§3.2), and their posts, follows and likes count as the
// person's. Profiles come from the root log only. For follows and likes the
// latest wins across all of a person's logs, by time (see `byTime`).

import { linkDevices } from './devices.js';

export const SHORT_ID_LENGTH = 8;

/** Sort time: the author's claim, but never later than when we received it. */
export const sortTime = (entry) => Math.min(entry.msg.ts, entry.receivedAt ?? entry.msg.ts);

/**
 * The counting entries of `person`'s logs of the given types, oldest first.
 * One log keeps its own order (seq), whatever its timestamps say; logs are
 * merged by time, a log's time never going backwards. Ties: root log first.
 */
function byTime(store, links, person, types) {
  const events = [];
  for (const author of links.logsOf(person)) {
    let time = 0;
    for (const entry of store.entries(author)) {
      if (!links.counts(entry)) break; // a removed device: nothing after upTo counts
      time = Math.max(time, entry.msg.ts);
      if (types.includes(entry.msg.type)) events.push({ entry, time, root: author === person ? 0 : 1 });
    }
  }
  events.sort((a, b) => a.time - b.time || a.root - b.root || a.entry.msg.seq - b.entry.msg.seq);
  return events.map((e) => e.entry);
}

/** People `me` follows, from all of their logs: Map(target -> ts of the follow). */
export function followsOf(store, me) {
  const links = linkDevices(store);
  const follows = new Map();
  for (const { msg } of byTime(store, links, me, ['follow'])) {
    const target = links.rootOf(msg.body.target);
    if (target === me) continue;
    if (msg.body.following) follows.set(target, msg.ts);
    else follows.delete(target);
  }
  return follows;
}

export function buildViews(store, me) {
  const links = linkDevices(store);
  const personOf = links.rootOf;
  const profiles = new Map(); // person -> { name, bio, enc, seq }
  const follows = new Map(); // person -> Set(target)
  const followers = new Map(); // target -> Set(person)
  const likes = new Map(); // message id -> Set(person)
  const posts = []; // entries, newest first
  const postCounts = new Map(); // person -> number
  const people = new Set(); // every person with a log

  for (const author of store.authors()) {
    const person = personOf(author);
    people.add(person);
    if (person !== author) continue; // device logs are read with their person
    for (const log of links.logsOf(person)) {
      for (const entry of store.entries(log)) {
        if (!links.counts(entry)) break;
        const { type, body, seq } = entry.msg;
        if (type === 'post') {
          posts.push(entry);
          postCounts.set(person, (postCounts.get(person) ?? 0) + 1);
        } else if (type === 'profile' && log === person) {
          profiles.set(person, { name: body.name.trim(), bio: body.bio ?? '', enc: body.enc, seq });
        }
      }
    }

    const following = new Map(); // target -> bool, last value wins
    const liked = new Map(); // message id -> bool, last value wins
    for (const { msg } of byTime(store, links, person, ['follow', 'like'])) {
      if (msg.type === 'like') liked.set(msg.body.target, msg.body.value);
      else if (personOf(msg.body.target) !== person) following.set(personOf(msg.body.target), msg.body.following);
    }
    const targets = new Set([...following].filter(([, on]) => on).map(([target]) => target));
    follows.set(person, targets);
    for (const target of targets) addTo(followers, target, person);
    for (const [target, on] of liked) if (on) addTo(likes, target, person);
  }

  posts.sort((a, b) => sortTime(b) - sortTime(a) || (a.id < b.id ? -1 : 1));

  const authorOf = (entry) => personOf(entry.msg.author);
  const view = {
    me,
    profiles,
    follows,
    followers,
    likes,
    posts,
    following: follows.get(me) ?? new Set(),

    /** The person a log belongs to: its root id, or the log's own id. */
    personOf,
    /** The person who wrote an entry, whichever of their devices it came from. */
    authorOf,
    /** A person's devices, removed ones included: [{ key, name, active, upTo, since }]. */
    devicesOf: (person) => links.devicesOf(person),
    /** Display name, or null if the person never published a profile. */
    nameOf: (author) => profiles.get(personOf(author))?.name ?? null,
    isFollowing: (author) => view.following.has(personOf(author)),
    likesOf: (messageId) => likes.get(messageId) ?? EMPTY,
    followersOf: (author) => followers.get(personOf(author)) ?? EMPTY,
    followingOf: (author) => follows.get(personOf(author)) ?? EMPTY,
    postCountOf: (author) => postCounts.get(personOf(author)) ?? 0,
    postsBy: (author) => posts.filter((e) => authorOf(e) === personOf(author)),
    /** Posts by people we follow, plus our own. */
    homeFeed: () => posts.filter((e) => authorOf(e) === me || view.following.has(authorOf(e))),
    /** Every person we know of: anyone with a log, followed, or followed by someone. */
    knownAuthors: () => new Set([...people, ...followers.keys()]),
  };
  return view;
}

const EMPTY = Object.freeze(new Set());

function addTo(map, key, value) {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

export const shortId = (id) => id.slice(0, SHORT_ID_LENGTH);
