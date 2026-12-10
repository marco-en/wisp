// The frames that replicate strands inside a conversation (docs/MESSAGING.md
// §3.2, §7), on a connection's `chat` channel (src/net/peer.js) and nowhere
// else. A strand is an ordinary append-only log whose key exists only inside
// one conversation, so these are the gossip frames of DESIGN.md §7.1 over
// strand ids instead of author ids:
//
//   chave { t, have, more? }   the strands the sender holds: { strand: latestSeq },
//                              chunked exactly as a global clock is, the last
//                              chunk without `more`
//   cwant { t, have }          send what follows these seqs; each chunk is a
//                              complete request, so these never carry `more`
//   cmsgs { t, msgs }          signed strand messages, at most ~64 KB per frame
//
// Why they are separate from `hello` / `have` / `want` / `msgs` at all: a
// strand must never enter the global clock (§3.2). Listing one there would
// publish that the log exists and ask every peer in the network to replicate
// it, which is the whole cost strands exist to avoid.
//
// Scope comes from the channel, not from a field: the frames travel encrypted
// under a key derived from the conversation's own room key (§7), so a frame
// can only be read by a member of the conversation it belongs to, and
// membership needs no separate proof.
//
// **Nothing uses these yet.** Stage B release 1 lands the wire format and the
// `chat` channel it rides on; the strand store, the room keys and the
// replication that drives them are stage C (§18).

import { isAuthorId } from '../core/feed.js';
import { MAX_CLOCK_ENTRIES, chunkClock, parseClock } from './clock.js';

export const STRAND_FRAME_TYPES = Object.freeze(['chave', 'cwant', 'cmsgs']);

// A strand id is an Ed25519 public key, so it is encoded like an author id.
export const isStrandId = isAuthorId;

const MAX_FRAME_CHARS = 512 * 1024;
const MAX_BATCH_CHARS = 64 * 1024;
const MAX_MSGS_PER_FRAME = 1000;

/** The `chave` frames announcing `clock` ({ strand: latestSeq } entries). */
export function haveFrames(entries) {
  const chunks = chunkClock([...entries]);
  return chunks.map((have, i) => ({ t: 'chave', have, ...(i < chunks.length - 1 && { more: true }) }));
}

/** The `cwant` frames asking for what follows `entries`. */
export function wantFrames(entries) {
  return chunkClock([...entries]).map((have) => ({ t: 'cwant', have }));
}

/** The `cmsgs` frames carrying `msgs`, batched so each frame stays sendable. */
export function msgsFrames(msgs) {
  const frames = [];
  let batch = [];
  let size = 0;
  const flush = () => {
    if (batch.length) frames.push({ t: 'cmsgs', msgs: batch });
    batch = [];
    size = 0;
  };
  for (const msg of msgs) {
    const length = JSON.stringify(msg).length;
    if (batch.length && (size + length > MAX_BATCH_CHARS || batch.length >= MAX_MSGS_PER_FRAME)) flush();
    batch.push(msg);
    size += length;
  }
  flush();
  return frames;
}

/**
 * Parse one frame of the conversation channel, decrypted. Returns
 * { t: 'chave' | 'cwant', have: Map, more } or { t: 'cmsgs', msgs }, or null
 * for anything else — junk, an oversized frame, a frame type this build does
 * not know. As with gossip, a bad entry inside a clock is dropped rather than
 * costing the frame.
 */
export function parseStrandFrame(data) {
  if (typeof data !== 'string' || data.length > MAX_FRAME_CHARS) return null;
  let frame;
  try {
    frame = JSON.parse(data);
  } catch {
    return null;
  }
  if (frame === null || typeof frame !== 'object') return null;
  if (frame.t === 'chave' || frame.t === 'cwant') {
    const have = parseClock(frame.have);
    if (!have) return null;
    return { t: frame.t, have, more: frame.t === 'chave' && frame.more === true };
  }
  if (frame.t === 'cmsgs') {
    const { msgs } = frame;
    if (!Array.isArray(msgs) || msgs.length === 0 || msgs.length > MAX_MSGS_PER_FRAME) return null;
    return { t: 'cmsgs', msgs };
  }
  return null;
}

export { MAX_CLOCK_ENTRIES, MAX_FRAME_CHARS, MAX_MSGS_PER_FRAME };
