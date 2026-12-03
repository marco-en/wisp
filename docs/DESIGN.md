# Wisp — Design

Status: draft · Last updated: 2026-12-02

A serverless social network that runs entirely in the browser. Peers connect over
WebRTC, store data in IndexedDB, and sign (and where needed, encrypt) everything
with WebCrypto.

The project was first called p2p-social. Protocol and storage identifiers keep that
prefix (`p2p-social/v1` namespace and room hashes, the sealed-box HKDF info, IndexedDB
database and Web Lock names, the `p2ps1.` invite-code prefix). Changing them would cut
existing peers off from the network and lose identities stored in browsers, so they stay
as they are until the next protocol version.

---

## 1. Goals and constraints

- **No backend we operate.** The app is a static site (e.g. GitHub Pages); all logic runs client-side.
- **Peer-to-peer transport** over WebRTC data channels.
- **Local-first storage**: each browser keeps its own replica; data spreads by gossip.
- **Self-authenticating data**: every message is signed, so any peer can relay it but nobody can forge or alter it.
- **End-to-end encryption** for private content.

The one unavoidable compromise: WebRTC needs **signaling** (exchanging SDP offers/answers
and ICE candidates) before a connection exists. We use public infrastructure we do not
run (WebTorrent trackers) plus fully serverless fallbacks (§5).

## 2. Architecture

```
┌──────────────────────────────────────────────┐
│ UI            feed · profiles · people · DMs │
├──────────────────────────────────────────────┤
│ Views         derived state (follows, likes, │
│               latest profile) from the logs  │
├──────────────────────────────────────────────┤
│ Store         signed append-only logs        │
│               (IndexedDB) + validation       │
├──────────────────────────────────────────────┤
│ Replication   gossip over data channels      │
├──────────────────────────────────────────────┤
│ Transport     WebRTC RTCDataChannel          │
├──────────────────────────────────────────────┤
│ Discovery     topics → peers                 │
│               trackers · invites · tabs      │
│               (Kademlia later, optional)     │
├──────────────────────────────────────────────┤
│ Crypto        WebCrypto: Ed25519, X25519,    │
│               AES-GCM, HKDF, PBKDF2          │
└──────────────────────────────────────────────┘
```

## 3. Identity

- An identity is a keypair; there are no accounts.
  - **Ed25519 signing key**: the public key *is* the user ID (32 bytes, base64url, 43 chars).
  - **X25519 encryption key**: for DMs; its public half is published in the signed profile, binding it to the identity.
- Keys are stored as `CryptoKey` objects in IndexedDB.
- **Backup**: a password-encrypted file containing the keys **and the user's own log**, so restoring never reuses sequence numbers (which would fork the log).
- Display names are not unique; the UI always shows a short ID next to the name.

## 4. Data model: one signed append-only log per user

Modelled on Secure Scuttlebutt.

```
{ author, seq, prev, ts, type, body, sig }
```

| Field   | Meaning |
|---------|---------|
| author  | Ed25519 public key |
| seq     | 1, 2, 3 … contiguous |
| prev    | id of the previous message (`null` when seq = 1) |
| ts      | author-claimed time; used for sorting only, never trusted. Feeds sort by `min(ts, receivedAt)`, where `receivedAt` is the local time this device first stored the message, so a future-dated post can't stay on top |
| type    | message type (below) |
| body    | type-specific content |
| sig     | Ed25519 signature over the canonical JSON of all other fields |

- **Message id** = SHA-256 of the canonical JSON of the full signed message.
- **Canonical JSON**: sorted keys, no whitespace, so every peer hashes and verifies identical bytes.
- The `seq` + `prev` chain makes sync trivial ("I have Alice up to 42"), makes tampering and gaps detectable, and needs no conflict resolution (single writer per log).

### Message types (v1)

| Type      | Body |
|-----------|------|
| `profile` | `{ name, bio?, enc }` — `enc` is the X25519 public key |
| `post`    | `{ text }` (later: `reply`, `root`, attachments) |
| `follow`  | `{ target, following: bool }` |
| `like`    | `{ target, value: bool }` |
| `dm`      | encrypted envelope (§7) |

State changes are new messages, never edits; the latest one wins.

### Validation (every incoming message)

Exact field set, types and lengths per type; size ≤ 16 KB; valid signature;
`seq` = last + 1 and `prev` = last id. Anything else is dropped.

## 5. Discovery and signaling

All signaling sources sit behind one **Discovery** interface:

```
join(topic)          start finding peers for a topic
leave(topic)         stop
on('peer', (conn, topic) => …)
```

A *topic* is `global` or `author:<id>` (§6). The rest of the system never knows
which mechanism produced a connection.

| Mechanism | How | Requires | Visibility |
|-----------|-----|----------|------------|
| **WebTorrent trackers** (default) | Announce on a shared info-hash; the tracker relays SDP offers/answers between peers in the same swarm | Public `wss://` trackers (e.g. `tracker.openwebtorrent.com`, `tracker.webtorrent.dev`) | Tracker sees IPs, SDPs and which info-hashes you join; never content |
| **Manual invite** | Copy/paste (or QR) a compressed offer code, then an answer code | Any side channel | Fully serverless |
| **BroadcastChannel** | Tabs of the same browser discover each other | Nothing | Dev/testing |

- **Non-trickle ICE**: wait for ICE gathering to finish so each side sends a single offer/answer.
- **STUN**: public servers (Google, Cloudflare). **No TURN by default**: peers behind symmetric NAT (~10–20%) may fail to connect directly, but still receive data via multi-hop gossip. TURN can be configured.
- **Tracker protocol notes**: one WebSocket per tracker carries announces for many info-hashes. Info-hash = first 20 hex chars of `SHA-1(namespace + "/" + topic)`. Peer id = 20 random characters, shared across trackers and topics so one remote peer is never connected twice.
- **Either side may dial**: a peer answers any offer unless it is already connected (or connecting) to that tracker peer id. If two peers dial each other at once (glare), each ends up holding one answered and one accepted connection to the other; both keep the one initiated by the smaller tracker peer id and close the other. (An earlier rule, "only the smaller id initiates", deadlocked per-author rooms: a newcomer with a large id was never dialed by members that already had enough peers.)
- **Offers only where someone is**: the tracker's announce reply carries the room size (`complete + incomplete`, which counts us). The first announce in a room goes out without offers; offers follow, right away, only if the reply shows somebody else there. Empty rooms never spend an `RTCPeerConnection`. At most 30 unanswered offers exist at once.
- **Announce cadence**: every 30 s while a room wants peers; afterwards the tracker's `interval`, clamped to 30–120 s. The global room makes 3 offers per announce until we have 8 connections.

## 6. Per-author rooms

### Idea

Besides the global swarm, every peer joins a tracker swarm for each author whose log
it holds or wants:

```
info_hash = SHA-1("p2p-social/v1/author/" + authorId)[0..20]
```

The swarm for Alice contains Alice herself (when online) and everyone replicating her
log, i.e. exactly the peers worth connecting to for her data. This answers
"who has Alice's log?" with no DHT, using the trackers we already depend on.

### Rules

Implemented as described here (milestone 5, brought forward), with the
parameters marked *as built* where they differ from or refine the original plan.

1. **Membership means "I replicate this author."** A peer joins `author:X` only if X is in its replication set (§7.1). It always joins its own room, so followers can find it directly.
2. **Room budget.** At most **N = 24 rooms** at once (configurable). Priority *(as built)*:
   1. own room;
   2. the profile on screen, so opening someone's profile always looks for them;
   3. followed authors, most recently active first (activity = their newest message we hold, or when we followed them, whichever is later; interaction signals such as likes and DMs come later);
   4. **on-demand rooms**: profiles viewed in the last 10 minutes.

   Authors past the budget still replicate through gossip from peers met elsewhere.
3. **Connection budget.** Connections belong to peers, not rooms. Limit: **≤ 30 live connections** in total, with a target of **2 per author room** and **8 for the global room** *(as built)*.
   - A connection *serves* `author:X` if the remote is X or holds X's log (from its `hello`/`want` clock, or because it sent us X's messages). For our own room, peers that *want* our log count too: they are our followers.
   - A room under target announces **with** offers (2 per announce), and only when the tracker reports somebody else in the room (§5).
   - A room at target announces **without** offers (`numwant: 0`): it stays discoverable to others but spends no new `RTCPeerConnection`s.
   - Offer generation (ICE gathering) is the expensive part, so it only happens for under-served rooms.
4. **One connection, many rooms.** A peer met in Alice's room joins normal gossip for everything both sides replicate. Duplicates are removed by tracker peer id across rooms and trackers, and by identity after `hello`.
5. **Leaving.** Unfollowing, or dropping out of the budget, sends `event: "stopped"` for that room after a 2-minute grace period. Existing connections stay open while they are useful.
6. **Announce cadence.** Follow the tracker's `interval`, clamped to 30–120 s. Cost per interval: rooms × trackers announces over a few sockets, which is cheap as long as most rooms are announcing without offers.

### Interaction with replication

- Connections record the topic that produced them. When a peer comes from `author:X`, `X` is synced first in the initial exchange.
- Being in a room doesn't promise fresh data; the clock exchange in `hello` settles who sends what.
- **Usefulness eviction**: when an author room has nobody serving it, others are in the room, and we are at the connection limit, close the peer that has contributed least (fewest new messages, then longest since the last one), never the last connection serving a joined room, and never a connection made by invite code or between tabs.
- **Wanted logs**: followed and viewed authors go into `hello.have` with seq 0, and are sent as a `want` to peers already connected when you follow someone. This is what tells the author (and holders) that you replicate them.

### Failure modes

| Case | Behaviour |
|------|-----------|
| Popular author (large room) | The tracker hands out a random subset; the 1–3 per-room target keeps the cost flat |
| Author with no online holders | Room is empty; fall back to multi-hop gossip from the global swarm |
| Sybil peers flood a room and serve nothing | Per-room connection cap plus usefulness eviction; signatures make bad data harmless, so the attack only wastes slots |
| Tracker down | Several trackers in parallel; per-author rooms degrade to global plus gossip |

### Privacy trade-off

Joining `author:X` reveals to trackers, and to peers in that room, that **your IP is
interested in X**. Follows are public messages anyway, but linking an IP to interests is
new information. Salting doesn't help, because anyone can compute the hash from a known
ID.

Mitigations:
- A **"private follow"** option that replicates via gossip only, never joining the room *(not built yet)*.
- A global setting to disable per-author rooms entirely *(built: Network → Author rooms)*.
- Later: TURN-only mode to hide IPs from peers.

## 7. Replication (gossip)

- One ordered, reliable data channel per peer; JSON frames.
- `hello { v, author, all, have: {authorId: latestSeq} }`, the first frame on every connection. `have` covers the sender's replication set (seq 0 = wanted but not held), which tells the other side what to push. `all: true` asks for every log the other side holds, including ones not listed (open replication, v1). `v` is the protocol version; a mismatch closes the connection.
- Each side sends what the other lacks for authors in the other's set, in ~64 KB batches with backpressure (`bufferedAmountLowThreshold`).
- New messages are forwarded to all other connected peers; duplicates (already stored) are not forwarded, which ends flooding loops.
- Gaps: on receiving seq 10 while holding 5, send `want { have: {author: 5} }` (throttled per peer and author).
- **Multi-hop**: data flows through intermediate peers, so direct connectivity to an author isn't needed.
- Duplicate connections between the same identities: a deterministic rule (keep the connection initiated by the lexicographically smaller ID) closes the same one on both sides.

### 7.1 Replication set ("social distance")

Yourself + people you follow (hop 1) + people they follow (hop 2), plus on-demand
authors while viewed. Blocked authors are purged and refused. This set defines both
what is stored and which per-author rooms are candidates (§6).

Scaling path: replace full-clock `hello` with SSB-style EBT (delta clocks, per-feed subscriptions).

## 8. Cryptography

- **Signatures**: Ed25519 on every message.
- **DMs: sealed box with hidden recipients.**
  - A random content key encrypts the payload (AES-256-GCM).
  - For each recipient, including the sender so they can read their own sent messages, an ephemeral X25519 key plus HKDF-SHA256 derives a key-wrapping key for the content key.
  - The envelope lists **no recipient IDs**. Clients trial-decrypt `dm` messages (one key agreement per entry) and keep what opens. Observers see that a DM exists and who sent it, not who receives it. Entries are shuffled.
  - The plaintext includes `from` and `to`; readers require `from === author`, which prevents re-posting someone else's ciphertext as your own.
- **Backup**: PBKDF2-SHA256 (600k iterations) + AES-GCM.
- **Peer handshake**: unauthenticated in v1 (stored data is self-authenticating). Later: a signed challenge in `hello` bound to the DTLS fingerprints.
- Ed25519/X25519 support is checked at startup; the app refuses to run without it.

## 9. Storage

- **IndexedDB**, not localStorage (≈5 MB, strings only, blocks the page).
- Object stores: `messages` (key = message id, index on author) and `meta` (keys, settings, block list, room priorities).
- In-memory index loaded at startup for fast views; quotas and pruning later.
- `navigator.storage.persist()` to reduce eviction.
- **Web Locks**: a profile can be open in one tab only, so two tabs never write the same log (which would fork it).
- `?profile=<name>` keeps separate databases and identities for local testing.

## 10. Threat model

| Threat | Mitigation |
|--------|------------|
| Forged or modified posts | Signatures + hash chain |
| Malicious relay peer | Every message re-validated on receipt |
| Spam / Sybil identities | Social-distance replication, blocking, size caps, per-room connection caps, usefulness eviction; rate limits later |
| XSS via content | User text only ever rendered as text (React escapes it; no `dangerouslySetInnerHTML`); CSP allows scripts only from the app's origin (inline styles are allowed for Material UI) |
| DM eavesdropping | End-to-end encryption, hidden recipients |
| Trackers / observers | See IPs, connection metadata and room membership (interest in authors), never content; private-follow option |
| Device theft | Keys as safe as the browser profile; backup is password-protected |

**Known limits**
- Deletes are best effort.
- One device per identity in v1 (multi-device needs device subkeys).
- No forward secrecy for DMs (Double Ratchet later).
- IPs are visible to peers (inherent to WebRTC; TURN-only mode later).

## 11. Kademlia: decision

**Not in v1.** Kademlia assumes cheap datagrams to arbitrary nodes. In browsers every
connection costs signaling plus ICE (seconds), only a few dozen connections are
practical, churn is high, and free key-pair IDs make Sybil/eclipse attacks cheap. Our
reads follow the social graph (gossip), not arbitrary key lookups.

Per-author rooms (§6) cover the main need, finding holders of a log, with existing
trackers. Kademlia stays an optional v2 Discovery backend (same `join`/`leave`
interface), used only for:

- signed, short-lived provider records ("peer P has author A");
- relaying SDP through existing connections to reach a peer by ID;
- reducing tracker dependence after bootstrap.

Data replication stays on gossip.

## 12. Roadmap

| Stage | Discovery | Replication |
|-------|-----------|-------------|
| v1    | Global tracker swarm, manual invites, BroadcastChannel | Gossip, open set |
| v1.5  | **Per-author rooms** (§6), done | Gossip, social-distance set (open set for now) |
| v2    | Optional Kademlia overlay for provider records and SDP relay | Gossip; EBT |

Milestones:
1. Core: crypto, feed format/validation, store, Node tests.
2. Network: WebRTC wrapper, gossip, BroadcastChannel and manual signaling.
3. UI: profile, posts, follow, like, people; global tracker swarm.
4. DMs, block list, backup/restore.
5. Per-author rooms with connection and room budgets (done, ahead of 4); social-distance replication.
6. Hardening: authenticated handshake, rate limits, EBT, TURN settings.
7. Later: attachments (hash-addressed chunks), groups, multi-device, PWA/offline.

## 13. Open decisions

- **Stack**: decided for the UI: React + Material UI, built with Vite (`src/ui`). The core and networking (`src/core`, `src/net`) stay plain ES modules with no dependencies, loaded directly by Node and browser tests. Still open: TypeScript, and libraries for the lower layers (Trystero, Dexie, `@noble/curves`).
- **Network scope**: one global network vs named communities (`?net=<name>`, which would prefix every topic).
- **Defaults for privacy**: per-author rooms on by default (recommended), or opt-in.
