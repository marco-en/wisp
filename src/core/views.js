// Derived state, computed from the logs in a store (DESIGN.md §2, "Views").
// Logs are replayed in seq order, so for profile/follow/like the latest message wins.

export const SHORT_ID_LENGTH = 8;

/** Sort time: the author's claim, but never later than when we received it. */
export const sortTime = (entry) => Math.min(entry.msg.ts, entry.receivedAt ?? entry.msg.ts);

export function buildViews(store, me) {
  const profiles = new Map(); // author -> { name, bio, enc, seq }
  const follows = new Map(); // author -> Set(target)
  const followers = new Map(); // target -> Set(author)
  const likes = new Map(); // message id -> Set(author)
  const posts = []; // entries, newest first
  const postCounts = new Map(); // author -> number

  for (const author of store.authors()) {
    const following = new Map(); // target -> bool, last value wins
    const liked = new Map(); // message id -> bool, last value wins
    let postCount = 0;
    for (const entry of store.entries(author)) {
      const { type, body, seq } = entry.msg;
      switch (type) {
        case 'profile':
          profiles.set(author, { name: body.name.trim(), bio: body.bio ?? '', enc: body.enc, seq });
          break;
        case 'post':
          posts.push(entry);
          postCount++;
          break;
        case 'follow':
          if (body.target !== author) following.set(body.target, body.following);
          break;
        case 'like':
          liked.set(body.target, body.value);
          break;
      }
    }
    postCounts.set(author, postCount);

    const targets = new Set([...following].filter(([, on]) => on).map(([target]) => target));
    follows.set(author, targets);
    for (const target of targets) addTo(followers, target, author);
    for (const [target, on] of liked) if (on) addTo(likes, target, author);
  }

  posts.sort((a, b) => sortTime(b) - sortTime(a) || (a.id < b.id ? -1 : 1));

  const view = {
    me,
    profiles,
    follows,
    followers,
    likes,
    posts,
    following: follows.get(me) ?? new Set(),

    /** Display name, or null if the author never published a profile. */
    nameOf: (author) => profiles.get(author)?.name ?? null,
    isFollowing: (author) => view.following.has(author),
    likesOf: (messageId) => likes.get(messageId) ?? EMPTY,
    followersOf: (author) => followers.get(author) ?? EMPTY,
    followingOf: (author) => follows.get(author) ?? EMPTY,
    postCountOf: (author) => postCounts.get(author) ?? 0,
    postsBy: (author) => posts.filter((e) => e.msg.author === author),
    /** Posts by people we follow, plus our own. */
    homeFeed: () => posts.filter((e) => e.msg.author === me || view.following.has(e.msg.author)),
    /** Every author we know of: anyone with a log, followed, or followed by someone. */
    knownAuthors: () => new Set([...store.authors(), ...followers.keys()]),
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
