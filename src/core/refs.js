// What a message points at (DESIGN.md §4.3).
//
// A reply is a post with `reply: { parent, root }`, a quote rewisp a post with
// `quote`, and a rewisp a message of its own with `target`. Each of those is a
// ref — `{ id, author }`, a message id plus the log it lives in — because a
// message id resolves to nothing on its own: rooms and gossip are keyed by
// author, so the author is what turns a reference into a fetch.
//
// Nothing here trusts a ref. The referenced message may be one this device
// never holds, and a ref to a message that was never written looks exactly
// like one that hasn't arrived yet. Validation (feed.js) checks the shape and
// stops there; readers cope with a dangling ref.

/** The refs of a reply: { parent, root }, or null for anything else. */
export const replyOf = (msg) => (msg?.type === 'post' ? msg.body?.reply ?? null : null);

/** The post a quote rewisp carries, or null. */
export const quoteOf = (msg) => (msg?.type === 'post' ? msg.body?.quote ?? null : null);

/** A rewisp's `{ target, value }`, or null for anything else. */
export const rewispOf = (msg) => (msg?.type === 'rewisp' ? msg.body : null);

/** True for a post that answers another message. */
export const isReply = (msg) => replyOf(msg) !== null;

/** True for a top-level post: one that is not a reply. */
export const isTopLevel = (msg) => msg?.type === 'post' && !replyOf(msg);

/**
 * Every message this one points at, as refs: a reply's parent and root, a
 * quoted post, the target of a rewisp that is on. An undone rewisp
 * (`value: false`) points at nothing worth fetching.
 */
export function refsOf(msg) {
  const refs = [];
  const reply = replyOf(msg);
  if (reply) refs.push(reply.parent, reply.root);
  const quote = quoteOf(msg);
  if (quote) refs.push(quote);
  const rewisp = rewispOf(msg);
  if (rewisp?.value) refs.push(rewisp.target);
  return refs;
}
