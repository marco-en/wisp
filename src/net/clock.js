// Clocks on the wire: { log: latestSeq } objects, as the `hello`, `have` and
// `want` frames of gossip carry them (DESIGN.md §7.1) and as the scoped
// `chave` / `cwant` frames carry them inside a conversation
// (docs/MESSAGING.md §7).
//
// A clock has one entry per log and so outgrows any frame: chunking is what
// keeps it sendable, and parsing an untrusted one means dropping whatever
// doesn't belong rather than refusing the lot.

import { isAuthorId } from '../core/feed.js';

export const MAX_CLOCK_ENTRIES = 100_000;
// A clock entry is ~49 characters and a clock holds one per log, so a clock
// has no bound of its own: one chunk per frame is what keeps it sendable.
// Chrome refuses a data-channel message over 256 KiB whatever the remote
// advertises, and 64 KiB is the size every implementation accepts, so chunks
// are kept under that with room to spare for the frame around them.
export const MAX_CLOCK_CHARS = 48 * 1024;

/** Parse an untrusted clock into a Map(author -> seq), dropping bad entries. */
export function parseClock(value, { maxEntries = MAX_CLOCK_ENTRIES } = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const clock = new Map();
  for (const [author, seq] of Object.entries(value)) {
    if (clock.size >= maxEntries) break;
    if (isAuthorId(author) && Number.isSafeInteger(seq) && seq >= 0) clock.set(author, seq);
  }
  return clock;
}

/**
 * Split clock entries into objects that each fit in one frame, in the order
 * given. Always returns at least one chunk, so a hello always has a `have`.
 */
export function chunkClock(entries, { maxChars = MAX_CLOCK_CHARS } = {}) {
  const chunks = [{}];
  let size = 0;
  for (const [author, seq] of entries) {
    const length = author.length + String(seq).length + 5; // "author":seq,
    if (size > 0 && size + length > maxChars) {
      chunks.push({});
      size = 0;
    }
    chunks[chunks.length - 1][author] = seq;
    size += length;
  }
  return chunks;
}
