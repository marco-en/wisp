// Order and delivery in a group, out of the clocks the frames carry
// (docs/MESSAGING.md §6.3). Pure functions over message records.
//
// There is no server, so there is no total order. Every group frame carries
// `clk`: for each member device, the number of the last frame its sender had
// read from that device in this epoch. That one field answers three questions
// at once, and none of them needs a message of its own:
//
//   - **Order.** A frame happens after every frame its clock names, so sorting
//     by causal depth — one more than the deepest frame it acknowledges — is a
//     linear extension of the causal order. Ties break the way the feed breaks
//     them (DESIGN.md §4): `min(ts, receivedAt)`, then id, so a future-dated
//     frame cannot pin itself to the bottom of a conversation.
//   - **Delivery.** If a frame from Bob acknowledges our frame 41, our 41 is
//     delivered to Bob. There are no delivery receipts to send, and no
//     metadata to leak by sending them.
//   - **Gaps.** A clock naming a frame we do not hold says exactly that
//     something is missing, so the interface can say "an earlier message
//     hasn't arrived" instead of showing a conversation with holes in it.
//
// The sender's own chain counter is what a clock counts, not a log `seq`: a
// log holds posts and bundles too, so a gap in it would be indistinguishable
// from an ordinary message, where a gap in a sender chain is exactly a frame
// that has not arrived.

/** Where a frame sits: its epoch, the device that wrote it, its chain number. */
const positionOf = (message) => `${message.e}/${message.author}/${message.n}`;

const timeOf = (message) => Math.min(message.ts, message.receivedAt);

/**
 * Order a group's messages, and say what the clocks imply about each one.
 *
 * @param {Array} messages  group message records: { id, author, e, n, clk, ts, receivedAt }
 * @returns {{ ordered: Array, gaps: number, acked: Map<string, number> }}
 *   gaps: frames some member has read and this device has not;
 *   acked: message id -> how many other member devices have read it.
 */
export function groupSummary(messages) {
  const byPosition = new Map();
  for (const message of messages) byPosition.set(positionOf(message), message);

  // How far each device had read from every other, at its latest frame.
  const acks = new Map(); // device -> Map(device -> highest n read)
  const held = new Map(); // `${e}/${device}` -> highest n we hold
  const claimed = new Map(); // `${e}/${device}` -> highest n anyone says they read
  for (const message of messages) {
    const reach = `${message.e}/${message.author}`;
    held.set(reach, Math.max(held.get(reach) ?? -1, message.n));
    let seen = acks.get(message.author);
    if (!seen) acks.set(message.author, (seen = new Map()));
    for (const [device, n] of Object.entries(message.clk ?? {})) {
      if (!Number.isInteger(n) || n < 0) continue;
      seen.set(device, Math.max(seen.get(device) ?? -1, n));
      const at = `${message.e}/${device}`;
      claimed.set(at, Math.max(claimed.get(at) ?? -1, n));
    }
  }

  // Causal depth, memoized, with a guard: a clock is a claim, and a claim can
  // describe a cycle. One that does contributes no depth rather than hanging.
  const depths = new Map();
  const visiting = new Set();
  const depthOf = (message) => {
    const at = positionOf(message);
    const known = depths.get(at);
    if (known !== undefined) return known;
    if (visiting.has(at)) return 0;
    visiting.add(at);
    let depth = 0;
    for (const predecessor of predecessorsOf(message, byPosition)) depth = Math.max(depth, depthOf(predecessor) + 1);
    visiting.delete(at);
    depths.set(at, depth);
    return depth;
  };

  const ordered = [...messages].sort(
    (a, b) => a.e - b.e || depthOf(a) - depthOf(b) || timeOf(a) - timeOf(b) || (a.id < b.id ? -1 : 1),
  );

  // A clock entry is about the epoch of the frame that carried it, so the
  // frames it names are the ones we should hold from that device in that
  // epoch. Anything above what we hold is a frame that has not arrived.
  let gaps = 0;
  for (const [at, n] of claimed) gaps += Math.max(0, n - (held.get(at) ?? -1));

  const acked = new Map();
  for (const message of messages) {
    let count = 0;
    for (const [device, seen] of acks) {
      if (device !== message.author && (seen.get(message.author) ?? -1) >= message.n) count++;
    }
    acked.set(message.id, count);
  }

  return { ordered, gaps, acked };
}

/** The frames one frame happened after: its own previous frame, and what its clock names. */
function predecessorsOf(message, byPosition) {
  const out = [];
  const own = byPosition.get(`${message.e}/${message.author}/${message.n - 1}`);
  if (own) out.push(own);
  for (const [device, n] of Object.entries(message.clk ?? {})) {
    if (!Number.isInteger(n) || device === message.author) continue;
    const earlier = byPosition.get(`${message.e}/${device}/${n}`);
    if (earlier) out.push(earlier);
  }
  return out;
}

/**
 * The clock for the next frame we write: for every member device, the highest
 * chain number we have read from it in this epoch. Kept keyed by device, which
 * is what a stored message holds, because the indices a clock travels as mean
 * something only in the epoch that numbered them.
 */
export function clockFor(messages, { e }) {
  const clk = {};
  for (const message of messages) {
    if (message.e !== e || !Number.isInteger(message.n)) continue;
    clk[message.author] = Math.max(clk[message.author] ?? -1, message.n);
  }
  return clk;
}

/**
 * A clock as it travels: the epoch's device **index** rather than a
 * 43-character id for each entry, which is what keeps a 128-device clock near
 * 400 bytes instead of 6 KB (§6.3). `index` is epochs.js `deviceIndex`.
 */
export function clockToWire(clk, index) {
  const at = new Map(index.map(({ device }, position) => [device, position]));
  const out = {};
  for (const [device, n] of Object.entries(clk)) {
    const position = at.get(device);
    // A device the epoch does not list — one linked since it was agreed — has
    // no index to travel as, so it is left out rather than guessed at.
    if (position !== undefined) out[String(position)] = n;
  }
  return out;
}

/** A clock as it arrived, with the devices of `index` put back. */
export function clockFromWire(clk, index) {
  const out = {};
  for (const [at, n] of Object.entries(clk ?? {})) {
    const entry = index[Number(at)];
    if (entry && Number.isInteger(n) && n >= 0) out[entry.device] = n;
  }
  return out;
}
