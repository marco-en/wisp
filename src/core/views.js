// Derived state, computed from the logs in a store (DESIGN.md §2, "Views").
//
// Everything is per person, not per log: a person's linked devices write logs
// of their own (§3.2), and their posts, follows, likes and rewisps count as the
// person's. Profiles come from the root log only. For follows, likes and
// rewisps the latest wins across all of a person's logs, by time (see
// `byTime`).
//
// Threads (§4.3) are assembled here as well: replies grouped by the message
// they answer, rewisps folded into one feed item per post. All of it describes
// what this device happens to hold — a thread lives in the log of everyone who
// replied, so a reply count is "replies here", never a total.

import { linkDevices } from './devices.js';
import { quoteOf, replyOf, rewispOf } from './refs.js';

export const SHORT_ID_LENGTH = 8;

// How far up a chain of replies we walk for a thread's first post or an
// entry's ancestors. Deep enough for any readable thread, and a stop in case a
// client ever writes a chain designed to be endless.
const MAX_THREAD_DEPTH = 64;

/** Sort time: the author's claim, but never later than when we received it. */
export const sortTime = (entry) => Math.min(entry.msg.ts, entry.receivedAt ?? entry.msg.ts);

const newestFirst = (a, b) => sortTime(b) - sortTime(a) || (a.id < b.id ? -1 : 1);
const oldestFirst = (a, b) => sortTime(a) - sortTime(b) || (a.id < b.id ? -1 : 1);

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
  const posts = []; // post entries, newest first, replies included
  const postCounts = new Map(); // person -> number of top-level posts
  const replyCounts = new Map(); // person -> number of replies
  const replies = new Map(); // message id -> the entries answering it, oldest first
  const rewisps = new Map(); // message id -> Set(person) whose latest rewisp of it is on
  const rewispsByPerson = new Map(); // person -> [{ entry, target }], newest first
  const entries = new Map(); // message id -> entry, counting messages only
  const people = new Set(); // every person with a log

  for (const author of store.authors()) {
    const person = personOf(author);
    people.add(person);
    if (person !== author) continue; // device logs are read with their person
    for (const log of links.logsOf(person)) {
      for (const entry of store.entries(log)) {
        if (!links.counts(entry)) break;
        const { type, body, seq } = entry.msg;
        entries.set(entry.id, entry);
        if (type === 'post') {
          posts.push(entry);
          const reply = replyOf(entry.msg);
          const counts = reply ? replyCounts : postCounts;
          counts.set(person, (counts.get(person) ?? 0) + 1);
          if (reply) addToList(replies, reply.parent.id, entry);
        } else if (type === 'profile' && log === person) {
          profiles.set(person, { name: body.name.trim(), bio: body.bio ?? '', enc: body.enc, seq });
        }
      }
    }

    const following = new Map(); // target -> bool, last value wins
    const liked = new Map(); // message id -> bool, last value wins
    const rewisped = new Map(); // message id -> { on, entry, target }, last wins
    for (const entry of byTime(store, links, person, ['follow', 'like', 'rewisp'])) {
      const { msg } = entry;
      if (msg.type === 'like') liked.set(msg.body.target, msg.body.value);
      else if (msg.type === 'rewisp') rewisped.set(msg.body.target.id, { on: msg.body.value, entry, target: msg.body.target });
      else if (personOf(msg.body.target) !== person) following.set(personOf(msg.body.target), msg.body.following);
    }
    const targets = new Set([...following].filter(([, on]) => on).map(([target]) => target));
    follows.set(person, targets);
    for (const target of targets) addToSet(followers, target, person);
    for (const [target, on] of liked) if (on) addToSet(likes, target, person);
    for (const [id, { on, entry, target }] of rewisped) {
      if (!on) continue;
      addToSet(rewisps, id, person);
      addToList(rewispsByPerson, person, { entry, target });
    }
  }

  posts.sort(newestFirst);
  for (const list of replies.values()) list.sort(oldestFirst);
  for (const list of rewispsByPerson.values()) list.sort((a, b) => newestFirst(a.entry, b.entry));

  // A reply names the first post of its thread, but that claim is the
  // replier's. Once the parent is held, the parent's own root wins: a reply
  // that claims a popular post as its root is moved to the thread it really
  // belongs to as soon as the chain arrives.
  const threadRoots = new Map(); // reply id -> the id of its thread's first post
  function threadRootId(entry, depth = 0) {
    const reply = replyOf(entry.msg);
    if (!reply) return entry.id;
    const known = threadRoots.get(entry.id);
    if (known) return known;
    const parent = entries.get(reply.parent.id);
    const root = parent && depth < MAX_THREAD_DEPTH ? threadRootId(parent, depth + 1) : reply.root.id;
    threadRoots.set(entry.id, root);
    return root;
  }

  const threadCounts = new Map(); // first post of a thread -> replies held anywhere under it
  for (const entry of posts) {
    if (!replyOf(entry.msg)) continue;
    const root = threadRootId(entry);
    threadCounts.set(root, (threadCounts.get(root) ?? 0) + 1);
  }

  const authorOf = (entry) => personOf(entry.msg.author);
  const following = follows.get(me) ?? new Set();
  const mine = (person) => person === me || following.has(person);

  /**
   * Feed items: { id, post, target, rewispedBy, time }. One item per post, so
   * a post rewisped by three people you follow is one item, and a post you
   * already have from its author gains the rewisp attribution rather than a
   * second item. Its place in the feed is the newest of the events that put it
   * there, which is what a rewisp is for. `post` is null while a rewisped post
   * hasn't arrived; `target` then says which log to look in.
   */
  function feedItems(postEntries, rewispEvents) {
    const items = new Map();
    const itemFor = (id) => {
      let item = items.get(id);
      if (!item) items.set(id, (item = { id, post: null, target: null, rewispedBy: [], time: 0 }));
      return item;
    };
    for (const entry of postEntries) {
      const item = itemFor(entry.id);
      item.post = entry;
      item.time = Math.max(item.time, sortTime(entry));
    }
    const byTarget = new Map();
    for (const event of rewispEvents) addToList(byTarget, event.target.id, event);
    for (const [id, events] of byTarget) {
      const post = entries.get(id);
      if (post && post.msg.type !== 'post') continue; // only posts travel on
      events.sort((a, b) => newestFirst(a.entry, b.entry));
      const item = itemFor(id);
      if (post) item.post = post;
      else item.target = events[0].target;
      item.rewispedBy = events.map((event) => event.person);
      item.time = Math.max(item.time, sortTime(events[0].entry));
    }
    return [...items.values()].sort((a, b) => b.time - a.time || (a.id < b.id ? -1 : 1));
  }

  const rewispEventsOf = (person) => (rewispsByPerson.get(person) ?? []).map((event) => ({ person, ...event }));

  const view = {
    me,
    profiles,
    follows,
    followers,
    likes,
    posts,
    replies,
    rewisps,
    following,

    /** The person a log belongs to: its root id, or the log's own id. */
    personOf,
    /** The person who wrote an entry, whichever of their devices it came from. */
    authorOf,
    /** A person's devices, removed ones included: [{ key, name, active, upTo, since }]. */
    devicesOf: (person) => links.devicesOf(person),
    /** Display name, or null if the person never published a profile. */
    nameOf: (author) => profiles.get(personOf(author))?.name ?? null,
    isFollowing: (author) => following.has(personOf(author)),
    likesOf: (messageId) => likes.get(messageId) ?? EMPTY_SET,
    followersOf: (author) => followers.get(personOf(author)) ?? EMPTY_SET,
    followingOf: (author) => follows.get(personOf(author)) ?? EMPTY_SET,
    postCountOf: (author) => postCounts.get(personOf(author)) ?? 0,
    replyCountBy: (author) => replyCounts.get(personOf(author)) ?? 0,

    /** The entry with this id if this device holds it and it counts, else null. */
    entryOf: (id) => entries.get(id) ?? null,
    /** Someone's top-level posts, newest first (their replies are separate). */
    postsBy: (author) => posts.filter((e) => authorOf(e) === personOf(author) && !replyOf(e.msg)),
    /** Someone's replies, newest first. */
    repliesBy: (author) => posts.filter((e) => authorOf(e) === personOf(author) && replyOf(e.msg)),
    /** Someone's rewisps that are on: [{ entry, target }], newest first. */
    rewispsBy: (author) => rewispsByPerson.get(personOf(author)) ?? EMPTY_LIST,

    /** The replies to a message that reached this device, oldest first. */
    repliesTo: (messageId) => replies.get(messageId) ?? EMPTY_LIST,
    /** Direct replies held here. Not a total: see the note at the top. */
    replyCountOf: (messageId) => (replies.get(messageId) ?? EMPTY_LIST).length,
    /** Replies held anywhere under a thread's first post. */
    threadCountOf: (rootId) => threadCounts.get(rootId) ?? 0,
    /** The first post of an entry's thread: verified through the parent where held, claimed otherwise. */
    threadRootOf: (entry) => threadRootId(entry),
    /** The chain above an entry, oldest first, as far as this device holds it. */
    ancestorsOf: (entry) => {
      const chain = [];
      for (let current = entry, i = 0; i < MAX_THREAD_DEPTH; i++) {
        const reply = replyOf(current.msg);
        const parent = reply && entries.get(reply.parent.id);
        if (!parent) break;
        chain.push((current = parent));
      }
      return chain.reverse();
    },
    /** People whose latest rewisp of a message is on. */
    rewispsOf: (messageId) => rewisps.get(messageId) ?? EMPTY_SET,
    /**
     * The refs a reply to this entry carries: the entry as parent, and the
     * first post of its thread as root — verified where we hold the chain, and
     * otherwise the claim the parent passes on. `author` is the log each lives
     * in, which is what makes it findable (§4.3).
     */
    replyRefsTo: (entry) => {
      const parent = { id: entry.id, author: entry.msg.author };
      const reply = replyOf(entry.msg);
      if (!reply) return { parent, root: parent };
      const root = entries.get(threadRootId(entry));
      return { parent, root: root ? { id: root.id, author: root.msg.author } : reply.root };
    },
    /** The post a quote rewisp carries, if this device holds it. */
    quotedBy: (entry) => {
      const quote = quoteOf(entry.msg);
      const post = quote && entries.get(quote.id);
      return post?.msg.type === 'post' ? post : null;
    },

    /**
     * Your feed: top-level posts and quotes by you and the people you follow,
     * their rewisps, and their replies to you or to someone you follow — a
     * reply to a stranger is half a conversation, so it stays on their page.
     */
    homeFeed: () =>
      feedItems(
        posts.filter((entry) => {
          if (!mine(authorOf(entry))) return false;
          const reply = replyOf(entry.msg);
          return !reply || mine(personOf(reply.parent.author));
        }),
        [me, ...following].flatMap(rewispEventsOf),
      ),
    /** Someone's page: their top-level posts and their rewisps, newest first. */
    personFeed: (author) => {
      const person = personOf(author);
      return feedItems(
        posts.filter((entry) => authorOf(entry) === person && !replyOf(entry.msg)),
        rewispEventsOf(person),
      );
    },
    /** Every person we know of: anyone with a log, followed, or followed by someone. */
    knownAuthors: () => new Set([...people, ...followers.keys()]),
  };
  return view;
}

const EMPTY_SET = Object.freeze(new Set());
const EMPTY_LIST = Object.freeze([]);

function addToSet(map, key, value) {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(value);
}

function addToList(map, key, value) {
  let list = map.get(key);
  if (!list) map.set(key, (list = []));
  list.push(value);
}

export const shortId = (id) => id.slice(0, SHORT_ID_LENGTH);
