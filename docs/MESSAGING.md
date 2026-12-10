# Wisp — Messaging: DMs and group chat

Status: **stage A built · stage B release 1 built** · the rest of B and C proposed · 2026-12-10

Stage B release 1 (§18) is the groundwork every client needs before anything writes a
ratcheted frame: the `chat` and `prekeys` types are validated, stored, replicated and
ignored ([src/core/feed.js](../src/core/feed.js)), the `strands` object store exists at
schema v4 ([src/core/idb-backend.js](../src/core/idb-backend.js),
[memory-backend.js](../src/core/memory-backend.js)), the `chat` data channel is negotiated
on every connection ([src/net/peer.js](../src/net/peer.js)), and the scoped `chave` /
`cwant` / `cmsgs` frames have their wire format
([src/net/strand-frames.js](../src/net/strand-frames.js), over
[clock.js](../src/net/clock.js), shared with gossip). Nothing writes or sends any of it.
Tests: `test/stage-b.test.js`, the new bodies in `test/feed.test.js`, and two browser
tests (the chat channel over real WebRTC, the strands store across a reopen).

Stage A is in [src/core/chat.js](../src/core/chat.js) (the payload, sealing, attachments),
[src/core/chats.js](../src/core/chats.js) (conversations, history, sending),
`Rooms#converse` ([src/net/rooms.js](../src/net/rooms.js)), `Media#addSource`
([src/net/media.js](../src/net/media.js)), and the Messages section
([src/ui/pages/MessagesPage.jsx](../src/ui/pages/MessagesPage.jsx),
[ConversationPage.jsx](../src/ui/pages/ConversationPage.jsx),
[components/chat.jsx](../src/ui/components/chat.jsx)). Tests: `test/chat.test.js`, and
five steps of `test/e2e/app-scenario.js`. Where the build differs from the plan below it
is marked *as built*.

A design for private one-to-one and group conversations. Bare `§` references point at
[DESIGN.md](DESIGN.md); this document's own sections are written out (`§3 here`).

What already exists, and what this builds on: a `dm` message type whose body is a sealed
box with hidden recipients, validated by `isSealedBox` in
[src/core/feed.js](../src/core/feed.js), and `seal`/`open` in
[src/core/crypto.js](../src/core/crypto.js), both tested. Nothing writes or reads one.
The design below starts from that envelope, says where it is not enough, and replaces it
in two further stages.

---

## 1. What messaging has to be, here

Five properties, in the order they cost:

1. **Confidential and authentic.** Only the people in the conversation read it; every
   frame is provably from the person whose name is on it.
2. **It arrives.** There is no server to hold a message for an offline recipient (§1), so
   delivery has to come out of replication.
3. **Forward secret, and post-compromise secure.** A stolen device must not open last
   year's conversations, and must not keep reading next month's. Today's sealed box fails
   both: one X25519 key opens every DM ever sent, and every one of those ciphertexts has
   been replicated to strangers who keep it for good. **This is the single most important
   gap**, because the ciphertext archive already exists by design.
4. **Metadata-poor.** Hidden recipients are not enough: in a system where everyone stores
   everyone's log, "who writes how many private messages, when" is published to the whole
   network.
5. **Multi-device**, which §3.2 made a first-class concern and which messaging makes
   harder (see §4.2 here).

Three things we do **not** attempt, written here so they are not discovered later:

- **Anonymity.** The sender of a frame is the author of the log it sits in. Hidden
  recipients hide one half of the pair, never both.
- **Deniability.** Signal's MACs give a recipient no way to prove to a third party who
  wrote a message. Wisp's frames are Ed25519-signed, because an unsigned message cannot
  enter a log at all (§4). A recipient who reveals a message key hands over a
  transferable proof of authorship. This is inherent to self-authenticating logs; it is a
  trade we make for store-and-forward with no server.
- **Hiding co-membership from members.** Everyone in a group learns who else is in it.

## 2. Three stages

Each is shippable on its own, in the roadmap's order (§13, milestone 4 then 12), and each
respects the two-release rule for new types (§4, and §18 here).

| Stage | What it adds | Envelope | Forward secrecy |
|-------|--------------|----------|-----------------|
| **A — DMs that work** *(built)* | 1:1 conversations, message requests, attachments, history | the `dm` sealed box **already accepted by every shipped client** | none |
| **B — the ratchet** *(release 1 built: both types accepted, nothing written)* | device prekeys, X3DH, Double Ratchet, header encryption, lookup tags | new `prekeys` and `chat` types | yes, plus post-compromise security |
| **C — groups and strands** | group chat, epochs, sender chains, causal order; chat moves off the public log | `chat` in per-conversation logs | as B |

Stage A is worth shipping *because* the type is already validated everywhere: it needs no
two-release wait and no protocol version bump, so DMs can exist while B is built. It must
ship with its weakness stated in the interface, not only here (§14 here), and with
**no expectation of history surviving into B**: stage B is a clean break (§18 here).

## 3. Where a private message lives

The central decision, and the one worth taking first because everything else hangs off it.

### 3.1 In the author's own log (stages A and B)

A `dm` or `chat` message is an ordinary message in the sender's log. Consequences, good
and bad, all of them structural:

- **Delivery is free.** Everyone replicating Alice carries her frames, so Bob gets them
  the next time he meets *anyone* who has them, not only Alice. Strangers are the
  store-and-forward layer this architecture otherwise lacks. For a network of mostly
  offline browser tabs, that is not a small thing.
- **Recipients must replicate the sender.** Bob only receives Alice's frames if Alice's
  log is in his replication set (§7.1). Under v1's open replication that is usually true
  by accident; under social-distance replication it is not. **So opening a conversation
  has to create a replication subscription in both directions** — a follow in everything
  but name. It must be the *private* follow of §6 ("not built yet"): gossip only, no
  per-author room, or else joining `author:Bob` tells the trackers that an IP that does
  not follow Bob publicly is very interested in him.
- **The whole network stores your chat.** Bandwidth and disk for people who can never
  read a byte of it, growing with how much you talk and how many followers you have.
- **The volume is public.** Not who you talk to — that stays hidden — but that you sent
  312 private frames yesterday between 21:00 and 23:30. Correlating two people's bursts
  is easy and needs no key.
- **A client that cannot parse a frame stalls the whole log.** Field sets are exact and
  `seq` must be contiguous (§4), so an unknown type is not skipped: everything after it
  looks like a gap. This is why `chat` needs its two releases (§18 here).

### 3.2 Strands: one private log per member, per conversation (stage C)

A **strand** is an append-only log like any other, written by a key that exists only
inside one conversation:

- When a device joins a conversation it generates a fresh Ed25519 **strand key** and
  writes its frames to that log and nowhere else.
- It announces the strand to the other members **inside the conversation**, encrypted,
  with a proof binding it to its device, exactly as a `device` message binds a device key
  to a root (§3.2):

  ```
  strandClaim = canonicalize({ t: "wisp/strand", convo: <group id>, device: <device key> })
  proof       = Ed25519(device key) over strandClaim
  ```

  So members know which member a strand belongs to, and nobody can plant one. The link
  between a strand and an identity never appears in public, because the announcement
  never leaves the conversation.
- Strands are validated by the same `feed.js` code as any log — signature, `seq`, `prev`,
  16 KB cap — and **persisted in their own object store** (§9 here), never in `messages`.
  `views` therefore never sees them: no strand turns into a person, a profile, a feed
  item or a line in "messages from N people stored in this browser".
- Strands are replicated only inside the conversation's room (§7 here), never listed in
  the global `hello` clock.

What that buys, against §3.1:

| | In the author's log | Strands |
|---|---|---|
| Who stores your ciphertext | everyone replicating you | conversation members only |
| Who knows you sent anything | everyone | members only |
| Store-and-forward when you are offline | any peer holding your log | other members only |
| Cost to strangers | real, and grows | none |
| Clock cost | adds to the global clock (§7.1) | scoped to the conversation |
| Public log | interleaved with chat | posts only |
| Observer sees | "an identity's log" | an unattributed log in an opaque room |

The price is the one line in the middle: **only members relay**. A 1:1 conversation where
both sides are offline makes no progress, where §3.1 would have let a follower carry the
frame. In a group, every other member is a relay, so groups lose almost nothing. For 1:1,
the sender's own other devices are relays too, and in practice two people who talk are
both usually reachable from the same social neighbourhood.

### 3.3 Recommendation

*As built: §3.1, as recommended.* A `dm` is a message in the sender's own log; a
conversation adds the other person's logs to `setWanted` and joins no room for them
(`Rooms#converse`), which is the private follow this needed.

Ship **§3.1 for stage A** — it is the only thing that works with no new message type —
and move to **strands in stage C**, when groups arrive and the volume is what makes the
public-log cost obvious. Stage B's `chat` type is defined so that the same envelope works
in either place: a frame does not know which log it sits in.

Two consequences to accept with the recommendation: stage A's frames are in the log for
good (append-only), so the public record will always show that some private messages were
sent in that period; and a conversation that began in stage A keeps its strand-less form
until it is re-established in stage C, which the interface reports as a session reset
(§13 here).

## 4. Keys

Everything is WebCrypto, as §8 requires: Ed25519, X25519, HKDF-SHA256, HMAC-SHA256,
AES-256-GCM. A Double Ratchet needs nothing more, so no new dependency and no change to
the startup capability check.

### 4.1 What exists

- **Root Ed25519 key** = the user ID. Its log is the root log (§3.2).
- **Device Ed25519 keys**, each with a log, linked from the root log with a proof.
- **One X25519 key per identity**, shared by every device, published in the signed
  `profile` as `enc`, which is what binds it to the identity.

The binding is strong in a way server-based messengers cannot match: the key lives in an
append-only, replicated, hash-chained log. Nobody — no server, no operator, no attacker
who steals one device — can silently swap it or silently add a device. Every such change
is a message with a `seq`, visible to everyone who replicates the log, and rewriting
history forks the log, which the store reports as a `conflict`. **Key transparency is a
property of the data model, not a feature to build.**

### 4.2 Device messaging keys, and why the shared X25519 key has to go

§3.2 says the X25519 key is safe to share across devices because "decrypting writes
nothing, so it cannot fork anything".

**A ratchet makes decryption a write.** Opening a frame advances a chain key and deletes
the message key. Two devices sharing one ratchet state, unable to see each other, would
each advance it differently, and from then on each would reject the other's view of the
session — the same failure as two writers on one log, in state that is not even
replicated. So:

- The identity X25519 key **stays**, published in `profile.enc`, and keeps exactly two
  jobs: stage A's sealed boxes, and the first contact of stage B when the sender holds no
  prekey bundle for the recipient yet. It is never a ratchet input.
- Every device gains a **messaging identity key** (X25519) and a rotating **signed
  prekey** (X25519), announced in that device's own log:

  | Type | Body |
  |------|------|
  | `prekeys` | `{ ik, spk, spkSig, exp }` |

  `ik` is the device's long-term messaging key, `spk` the current prekey, `spkSig` the
  device's Ed25519 signature over `canonicalize({ t: "wisp/prekey", ik, spk, exp })`, and
  `exp` when it should stop being used. Latest message wins, like every other piece of
  state (§4). A device publishes one at creation and rotates the prekey every 30 days.
  The signature is redundant inside a signed log and is there anyway, so a bundle quoted
  out of a log — in an invite code, say — still verifies on its own.

  *As built in release 1*: both keys are validated as X25519 public keys (the encoding of
  an author id), `spkSig` as a signature, and `exp` as a positive integer — not against
  the clock, because a message is valid for good and whether a prekey is too old to start
  a session with is a decision at the time of use. A prekey equal to the device's
  long-term key is refused, since it would make two of X3DH's three agreements the same
  value. `verifyMessage` rejects a bundle the log's own device did not sign.

- **No one-time prekeys.** They are the part of X3DH that needs a server to hand out
  single-use values, which §1 forbids. What they buy is replay protection for the first
  message, and **the log gives that for free**: a frame sits at one `seq` in one log, so a
  replayed first message is a byte-identical duplicate the store already rejects
  (`duplicate`), and a *different* message at that `seq` is a `conflict`. The cost of
  dropping them is the one X3DH itself documents: the initial session has no
  post-compromise security until the recipient's first ratchet step.

### 4.3 The handshake

Alice starts a session with Bob's device *d*, using `prekeys` from *d*'s log:

```
DH1 = X25519(IK_A,  SPK_d)
DH2 = X25519(EK_A,  IK_d)
DH3 = X25519(EK_A,  SPK_d)
RK0 = HKDF-SHA256(ikm = DH1 ‖ DH2 ‖ DH3, salt = 32 zero bytes,
                  info = "p2p-social/v1/chat/x3dh")
AD  = rootA ‖ deviceA ‖ IK_A ‖ rootB ‖ d ‖ IK_d ‖ convoId
```

`EK_A` is a fresh ephemeral, sent in the first frame's header. `AD` is authenticated data
on every AES-GCM operation in the session, so a frame cannot be replayed into another
session, another conversation, or another pair of devices. Including both root ids is what
makes the session about *people*, not keys.

### 4.4 The ratchet

Standard Double Ratchet, with header encryption, which Wisp wants anyway (§5 here):

- **DH ratchet**: each side sends a new X25519 public key in the header when it next
  speaks after receiving; `RK, CK = HKDF(RK, X25519(…))`. Every round trip gives
  post-compromise security.
- **Symmetric ratchet**: `CK' = HMAC(CK, 0x02)`, and from `HMAC(CK, 0x01)` one HKDF
  expansion yields, in order, a **32-byte message key**, a **12-byte nonce** and an
  **8-byte lookup tag**. Message keys are single-use, so the nonce is derived rather than
  carried — twelve bytes saved per frame and no way to reuse one.
- **Header keys** come from the root chain, so a header is encrypted too.
- **Skipped keys** (out-of-order delivery, a device offline for a month) are kept per
  chain: at most **2000**, discarded after **30 days**, whichever comes first. The cap is
  what stops a peer forcing unbounded derivation; the expiry is what makes "old frames
  stop being readable" true rather than aspirational (§10 here).

### 4.5 Group keys: epochs and sender chains

Full MLS/TreeKEM wants a delivery service that gives every member the same order. There
isn't one, and building one would be building a server. So: **sender keys, per epoch**.

- An **epoch** is a membership generation: `{ n, members, admins }`, where `members` is a
  list of `{ root, devices: [{ device, ik }] }`.
- In epoch `n`, each member device generates one **sender chain** (a random 32-byte chain
  key) and distributes it **once** to every other member device over the pairwise ratchet
  of §4.4. O(members × devices) key entries per epoch, not per message.
- A frame is encrypted once under a message key from the sender's own chain, which
  advances exactly as in §4.4 and yields the same (key, nonce, tag) triple. So a group of
  sixty costs the same per message as a 1:1.
- **Forward secrecy within an epoch** comes from the chain; **post-compromise security**
  comes from a new epoch. Epochs roll on any membership change, and otherwise after
  **7 days** or **2000 frames**, whichever comes first.
- **Sender authentication is stronger than plain sender keys.** In Signal's group model a
  member holding the sender key could forge another member's message if the transport let
  it; here every frame is a message in the sender's own signed log, so forging one means
  forging an Ed25519 signature. A group member cannot put words in another member's mouth.
- **Transcript integrity** is also structural: a member cannot show two different
  histories to two members, because that means two messages at one `seq` in one log, which
  is a fork every holder detects (§4).

Key distribution for a new epoch is itself a `chat` frame with a `keys` payload, carried
by the pairwise sessions. A member who misses it asks for it: an `epoch` request names the
epoch number, and any member answers.

## 5. The envelope

One new message type for stages B and C, deliberately shaped like the existing sealed box
so validation is the code already written:

| Type | Body |
|------|------|
| `chat` | `{ k: [ { t, h, w } … ], c }` |

| Field | Bytes → base64url chars | What |
|-------|------------------------|------|
| `t` | 8 → 11 | lookup tag, from the chain step (§4.4) |
| `h` | 54–86 → 72–115 | AES-GCM under the header key: `{ dh?, pn, n, e?, g? }` |
| `w` | 48 → 64 | AES-GCM: the wrapped content key |
| `c` | ≤ 9000 → ≤ 12000 | AES-GCM under the content key: the padded payload |

- **1:1**: one entry in `k` per recipient device, **plus one per other device of the
  sender's own** — which is how your phone sees what you wrote on your laptop, and why
  §4.2's per-device keys are not optional. The payload is encrypted once; only the 150-odd
  bytes of a key entry are per device.
- **Group**: a single entry in `k`, whose tag and wrapping key come from the sender's
  chain for the current epoch. Every member finds the same entry with the same tag.
- **Lookup tags replace trial decryption.** Stage A's hidden recipients cost one X25519
  agreement per entry per `dm` seen, on every client in the network; with ratchets there
  is no single key to try at all. Each receiver instead precomputes the next **256** tags
  per chain into an index, so dispatch is a map lookup. A tag that matches nothing, from
  an author whose session we know, is looked for by stepping that chain up to the skipped
  cap; anything else is ignored and counted. Tags are pseudorandom and change every frame,
  so an observer cannot even cluster two frames into one conversation.
- **Padding.** The payload is padded to the next of **256, 1024, 4096, 9000** bytes, so
  length says almost nothing. A typical line of chat is indistinguishable from any other.
- **Payload** (CBOR or JSON, decided with the stack question in §14):

  ```
  { v, from, to | g, ts, clk?, text?, images?, reply?, kind?, pad }
  ```

  `from` must equal the identity the frame's log author belongs to — stage A's rule
  `from === author`, widened as §3.2 said it would have to be, and checked after
  decryption so a member cannot relabel someone else's ciphertext. `kind` carries the
  non-text frames: `keys`, `epoch`, `receipt`, `typing`, `remove`, `add`, `leave`.

**Validation** (`isChatBody`, beside `isSealedBox`): exact field sets; `k` of 1 to **32**
entries, no duplicate tags; `c` between 22 and 12000 base64url chars; every field a
base64url string of the length above; whole message ≤ 16 KB. Nothing in a `chat` body is
trusted beyond its shape — it is opaque bytes to everyone but a member.

*Built as described in release 1, with `LIMITS.chatKeys` for the entry cap and
`LIMITS.sealedCiphertextLength` for the payload, which stage A already had. Duplicate tags
are refused because they would make dispatch ambiguous for whichever receiver they collide
for, and cost nothing to catch here.*

## 6. Conversations

### 6.1 One to one

A conversation is identified by the pair of root ids, sorted and hashed:

```
convoId = base64url(SHA-256("p2p-social/v1/convo/dm/" + idLow + "/" + idHigh))
```

so both sides compute the same id with no negotiation, and the id reveals the pair only to
someone who already guessed it.

### 6.2 Groups

- **Id**: `base64url(SHA-256("p2p-social/v1/convo/group/" + creator + "/" + nonce))`,
  with a random 16-byte nonce. Not derived from any key, so re-keying never changes the
  id.
- **Membership** lives in the encrypted epoch state, not in any public message: who is in
  a group is not public. The creator is the first admin; **any member may add**, **only an
  admin may remove**, admins may promote, anyone may leave. (The alternative — adds
  restricted to admins — is §21's open decision.)
- **Concurrent changes** are inevitable with no total order. The rule: epochs are ordered
  by `(n, author id)`; two changes proposing the same `n` are merged as **union of adds,
  and removals win over adds**, because a removal is the safety-critical half and a
  member wrongly kept is worse than one wrongly dropped. The merge produces epoch `n+1`,
  and the interface says a concurrent change was merged rather than hiding it.
- **Invites** are a frame to the invitee over the pairwise session: the group id, the
  current epoch with its member list, and the sender chains the invitee needs. Out of band
  — someone not reachable by DM — an invite code in the §4.4 style carries the group id,
  the inviter's prekey bundle and a single-use invite key; it expires in 48 hours, and the
  code is what proves the holder was invited.
- **History before joining is not readable**, because the new member holds no earlier
  chain keys. An inviter may *offer* to share a transcript, which is then an ordinary
  attachment and visibly a copy, not a recovered original.
- **Removal** means a new epoch, new sender chains distributed to everyone but the removed
  member, and a new conversation room (§7 here), so they lose rendezvous as well as keys.
  Everything they already received, they keep; nothing can change that.
- **Size**: at most **64 members** and **128 member devices**. The bound comes from the
  epoch distribution (one key entry per device, in 16 KB frames), from the vector clock,
  and from a room where everyone tries to connect to everyone.

### 6.3 Order and delivery

No server, so no total order. Each frame carries `clk`: a vector clock over the
conversation's logs, as a sparse map from the epoch's member-device **index** to the last
`seq` seen from it — indices, not 43-character ids, which is what keeps a 128-member clock
near 400 bytes instead of 6 KB.

- **Order on screen** is a topological sort of the causal order, ties broken by
  `min(ts, receivedAt)` then by id — the feed's rule (§4), for the same reason: a
  future-dated frame must not pin itself to the bottom of a conversation.
- **Delivery and read state fall out of the clocks.** If Bob's latest frame acknowledges
  my `seq` 41, my 41 is delivered. No delivery receipts to send and no metadata to leak.
  Read receipts are a `receipt` frame, **off by default**.
- **Gaps are visible.** A clock referring to a frame we do not hold says, exactly, that
  something is missing — so the interface can say "an earlier message hasn't arrived"
  instead of silently showing a conversation with holes.

## 7. Discovery and transport

Conversations get rooms of their own, through the existing Discovery interface (§5), with
an info-hash **only members can compute**:

```
roomKey  = HKDF(convoSecret, salt = "p2p-social/v1/convo/room", info = epoch ‖ day)
info_hash = SHA-1("p2p-social/v1/convo/" + base64url(SHA-256(roomKey)))[0..20]
```

- `day` is the UTC day number, and a member announces in **yesterday's, today's and
  tomorrow's** rooms, so a clock that is off by hours still meets people. Rotation stops a
  tracker from linking a conversation's traffic across days.
- A tracker learns that some set of IPs is in some opaque room. It cannot tell whose
  conversation, or that it is a conversation at all. It still learns that those IPs talk
  to each other — unavoidable, since that is the service a tracker provides. Relay-only
  mode (§5) hides the IPs from the other members but not from the tracker.
- **Frames on the wire are encrypted again**, under a key derived from `roomKey`, exactly
  as pairing frames are (§3.2, step 3): HKDF with info `frames`, a per-direction counter,
  AES-256-GCM. So membership proves itself — someone in the room without the key cannot
  read or send a single frame — and the chat channel needs no separate authentication.
  A removed member is locked out at the next epoch.
- **Strand replication** is scoped to that channel: a `chave` / `cwant` exchange over the
  conversation's own strand ids, never the global `hello` clock (§7.1). A third data
  channel beside `gossip` and `blobs` keeps chat off both.

  *As built in release 1*: the channel is negotiated on every connection (`chat`, id 2),
  and the frames have their format — `chave { have, more? }`, `cwant { have }` and
  `cmsgs { msgs }`, the clock chunked as gossip chunks its own. Nothing sends them yet.
  Their scope comes from the channel rather than a conversation id in the frame: a frame
  travels encrypted under the room key, so only a member can read one, and membership
  needs no separate proof. One conversation per encrypted channel is therefore assumed,
  and multiplexing two conversations with the same peer onto one connection is left to
  stage C to settle.
- Rooms count against the room budget (§6) at a priority between followed authors and
  referenced authors, with at least **2** slots reserved for conversations with unread
  frames, because a message waiting is more urgent than a profile that might be viewed.
- When no member is reachable, stage A falls back to gossip through the public log; stage C
  simply waits, and the interface says the message has not left the device yet.

## 8. Attachments

Images in chat reuse the composer pipeline of §4.2 unchanged — EXIF stripped, re-encoded,
sized, placeholder generated — and then diverge:

- Each image gets a **random 32-byte key**; the blob stored and transferred is the
  **AES-GCM ciphertext**, and its hash — the content address — is the hash of the
  ciphertext. So a blob reveals nothing, and two people sending the same picture do not
  produce the same hash.
- The key, the plaintext hash, the dimensions and the alt text travel in the frame's
  payload. A decrypted blob is checked against the plaintext hash before it is shown.
- **Serving them needed a new rule, and it turned out to be a smaller one.** §7.2 fetches
  only hashes that a *signed post* references, which no sealed message does, so the image
  layer gained `Media#addSource`: another place a blob reference can come from, giving the
  ciphertext's size, a log to ask for it, and that it is never evicted. The conversation
  service answers it from the payloads it has opened.

  *As built*, serving is left as it was — **any peer holding a blob serves it to anyone
  who asks by hash**. The plan said members only. Holding to that would have cost the one
  thing this architecture is short of, a relay for an offline sender, and bought nothing:
  the blob is ciphertext under a key only the conversation has, and its hash appears
  nowhere but inside a sealed payload. A stranger somehow given the hash gets bytes they
  cannot read. So strangers relay DM attachments without learning anything.
- The sender **pins** a chat blob until every member's clock acknowledges the frame, or
  for 30 days, then lets it fall into the ordinary 100 MB cache (§9). A recipient pins
  what it has decrypted while the conversation's history retention holds it (§10 here).
- Whether an encrypted blob may be relayed by non-members — turning strangers into
  storage for ciphertext they cannot read, with the spam risk that invites — is an open
  decision (§21 here).

## 9. Local state, history and backup

*As built, two of the four below: `chatMessages` in stage A, plus the meta keys
`chatScan` (how far each log has been read) and `chatState` (read marks, accepted and
declined conversations); and `strands` in stage B release 1, at schema v4, empty until
stage C writes it. `chatSessions` arrives with the ratchet in release 2.*

Four new IndexedDB stores (schema v3, §9):

| Store | Key | Holds |
|-------|-----|-------|
| `chats` | conversation id | members, epochs, admins, my strand keys, unread and retention settings |
| `chatSessions` | session id | ratchet state, skipped keys, the precomputed tag index |
| `chatMessages` | frame id | **plaintext**, decrypted, with its causal position and delivery state |
| `strands` | message id | strand logs, validated like any log, invisible to `views` (§3.2 here) |

The third is the one that changes an assumption. Until now the log *was* the storage: a
message could always be re-read from its bytes. A ratcheted frame cannot — once its
message key is gone the ciphertext is noise, to us as much as to anyone. **So a
conversation's history is local plaintext, and it is the only copy.** It is as safe as the
browser profile, and nothing else.

*As built in stage A the backup does **not** carry it, and need not: the sealed messages
are in the logs the backup already holds, and the one key that opens them is in it too, so
a restore reads the conversations again from seq 1. What a restore cannot bring back is
the **attachments** — §3.1 collects the images of posts — so those return only from a peer
that still holds them. From stage B on, a message key is spent and discarded, and the
paragraph below applies in full.*

That makes the backup (§3.1) carry it: `chats`, `chatMessages` and decrypted attachments
go into the same password-encrypted file, in a new manifest section, under the same
PBKDF2-SHA256 at 600k iterations and AES-256-GCM. What a backup must **not** carry is live
ratchet state: restoring a snapshot of a ratchet means reusing keys the live device has
already spent. So a restore brings back **history and conversation membership**, and every
session re-handshakes into a new epoch — reported in the interface as a session reset, in
the same place a key change is (§13 here). A backup is therefore the only protection
against losing a conversation with a browser profile, and the Backup card should say what
it is protecting now that it protects more.

## 10. Deletion, and messages that really disappear

§11's "deletes are best effort" is true of posts and cannot be fixed: a public message
replicated to strangers is out of your hands for good.

Chat is the opposite, and it is worth being explicit about why. A ratcheted frame is
readable only through a message key held in one place — the recipient's device. **Discard
the key and the ciphertext is unrecoverable, even by the person who holds it.** Append-only
storage, which makes deleting a post impossible, makes deleting a message *complete*.

So:

*Not in stage A, where discarding the plaintext makes nothing unreadable: the box and the
key that opens it both stay. What is built is "Remove from this device", which removes the
plaintext and stops this device reading those messages again — and says, in the dialog,
that the sealed messages stay in the logs they belong to.*

- **Retention** is per conversation: keep everything (default), or discard plaintext and
  keys after 24 hours, 7 days, or 30 days. Set by either side, applying to its own copy;
  a shared setting is a request, and the interface says so rather than promising it.
- **Delete for me** removes the plaintext and the key. Nothing remains to re-decrypt.
- **Delete for everyone** is a `kind: "remove"` frame other clients honour. It is a
  request, like everywhere else, and the interface must not imply more.
- The skipped-key expiry of §4.4 means an undelivered frame stops being deliverable after
  30 days, which is the same property seen from the other end.

## 11. Unsolicited messages, requests, blocking

The anti-spam mechanism is already in the architecture: **a frame that nobody replicates
never arrives.** Under social-distance replication (§7.1), a stranger's log is not in your
set, so their frames do not reach you at all.

- **Message requests** *(built)*. A first message from someone you do not follow lands in
  a requests list, not the conversation list: no unread badge, and nothing of theirs is
  fetched until it is accepted. Accepting and declining are both local, so the sender is
  told nothing either way. Accepting creates the private follow of §3.1 here; declining blocks
  quietly, with no signal to the sender.
- **Cold contact** — someone genuinely outside your neighbourhood — needs a deliberate
  act: a **contact code**, the §4.4 encoding of `{ root, device, prekey bundle }`, which
  you hand out as you hand out a pairing code. Holding one is what lets a stranger's first
  frame reach you, and you can stop honouring a code at any time.
- **Blocking** already purges and refuses a log (§7.1); a blocked person's frames are
  dropped before decryption is attempted.
- **Rate limits** per sender per conversation, so a member cannot flood a group's room.

## 12. Multi-device

What §3.2 left for later, now concrete:

- Each device has its own messaging keys and its own sessions (§4.2 here). A 1:1 between
  two three-device people is nine sessions, which is Signal's arithmetic and is why the
  content key is wrapped per device rather than the payload encrypted per device (§5 here).
- A frame is addressed to **the sender's other devices too**, so sent messages appear
  everywhere.
- **Pairing a new device** (§3.2) gains two steps: the new device publishes `prekeys` in
  its own log, and the main device hands over `chats` and `chatMessages` — the history —
  in the same encrypted exchange that already carries the logs. It does **not** hand over
  ratchet state; the new device establishes its own sessions, and its first frame to each
  conversation is what tells the others it exists.
- **Removing a device** (`active: false`) must also roll every group epoch the identity is
  in and re-handshake every 1:1 session, or the removed device keeps reading. That is new
  work the current removal does not do, and the interface should report it as part of
  removal rather than leaving it silent.
- A device removed while offline cannot be made to forget anything. As with a stolen key
  (§3.2), the window is until the removal reaches the others.

## 13. Verification, and when keys change

Wisp starts ahead here: **the user ID is the public key**, shown next to every name
already (§3), so there is no trust-on-first-use problem for the identity key and no
"safety number" to invent. Verifying a contact is comparing the 43-character id, in
person or over a channel you trust — or scanning it.

What can change is the set of devices and prekeys under that id. Because those changes are
messages in a replicated, hash-chained log (§4.1 here), they are **auditable, not merely
notified**: a client can show when a device appeared, which log said so, and that no
history was rewritten. The interface should distinguish three cases, which other
messengers blur into one warning:

| What happened | What a reader can verify | What to show |
|---------------|--------------------------|--------------|
| New device linked | a `device` message with a valid proof, at a `seq`, in the root log | "Bob added a device, 3 days ago" — informational |
| Prekey rotated | a `prekeys` message in that device's log | nothing |
| Session reset (restore, reinstall) | a handshake that does not continue the old chain | a notice in the conversation, with the date |
| Fork | two messages at one `seq` | a warning, and refuse to send until resolved |

The last row is the one no server-based messenger can offer, and the one that matters: a
forked log is evidence of a cloned identity or a tampering attempt, and the store already
detects it.

## 14. Interface

- A **Messages** section in the navigation ([src/ui/layout/navigation.jsx](../src/ui/layout/navigation.jsx)), with a conversation list,
  a requests list, and per-conversation screens. One more `NAV_ITEMS` entry and one more
  route.
- The composer is the one from §4.2, in a conversation shell: text, up to 4 images, alt
  text. Replies within a conversation reuse the `reply` refs of §4.3.
- **State that is honest.** Sending, sent, delivered (from the clock), and "not sent yet:
  nobody in this conversation is reachable" — which is a real and frequent state here and
  must not be shown as a failure.
- **Stage A says what it is.** A one-line, dismissible note in every conversation:
  messages are encrypted end to end, and a stolen device can read the whole history. It
  comes down in stage B.
- Group screens show members with their short ids, who may add and remove, when the epoch
  last changed, and any merged concurrent change (§6.2 here).
- **The §10 boundary holds**: `src/core/` and `src/net/` stay free of the interface, so
  failures carry a `code` and `params` beside an English `message` — a `ChatError`
  alongside `ImageError`, `BackupError`, `PairingError` — and the interface translates by
  `errors.<code>`. Every string is in the seven catalogues; nothing ships English-only.

## 15. What each party learns

| | Stage A (sealed box in the public log) | Stage B (ratchet, public log) | Stage C (strands) |
|---|---|---|---|
| A tracker | which author rooms your IP joins | same | plus: your IP is in some opaque room with these other IPs |
| Any peer replicating you | that you sent *n* private frames, when, how big | same, minus size (padded) | nothing |
| A conversation member | everything in the conversation; co-membership | same | same |
| Your relay, if you set one (§5) | IP pairs, timing, volume; never content | same | same |
| Someone who steals your device | **every conversation, for ever** | history on that device; nothing older than its retention; nothing future after the next epoch | same |
| Someone who archived the network's traffic | everything, once they get your key | nothing | nothing, and no archive to hold |

The bottom two rows are the argument for stage B, and the second row is the argument for
stage C.

## 16. Threat model additions

Rows for §11:

| Threat | Mitigation |
|--------|------------|
| Reading a stolen device's whole message history | Double Ratchet: message keys are single-use and discarded; retention discards plaintext; a new epoch locks the thief out of what follows (§4.4 here) |
| An archive of replicated ciphertext, opened later with a stolen key | Forward secrecy; and in stage C there is no archive, because non-members never hold a frame (§3.2 here) |
| A group member forging another member's message | Every frame is a message in the sender's own signed log, so sender keys do not grant impersonation (§4.5 here) |
| A member showing two different transcripts | Two messages at one `seq` is a fork, which every holder detects (§4) |
| A removed member reading on | New epoch, new sender chains, new conversation room; they keep only what they had (§6.2 here) |
| A silent extra device, or a swapped key | Impossible to do silently: both are messages in an append-only replicated log, auditable by date and `seq` (§13 here) |
| Correlating private traffic volume | Padding to size buckets; in stage C, frames never reach non-members |
| Linking a conversation's traffic across days | The room hash rotates per epoch and per UTC day (§7 here) |
| Chat attachments fetched by strangers | Blobs are ciphertext under a per-image key, hashed after encryption, and served only to members (§8 here) |
| Trial-decryption cost as an amplification vector | Lookup tags: a frame costs a map lookup, not a key agreement per session (§5 here) |
| A flood of frames into a group room | Per-sender rate limits, the per-room connection cap (§6), and signatures making bad frames harmless |
| Replaying a first message, which one-time prekeys would have stopped | A frame sits at one `seq` in one log: a replay is a `duplicate`, a substitution a `conflict` (§4.2 here) |

## 17. Parameters

| | Value | Why |
|---|-------|-----|
| Group members · member devices | 64 · 128 | epoch distribution fits 16 KB frames; a room where all connect to all |
| Key entries per frame | 32 | ~150 bytes each, beside a 9 KB payload |
| Ciphertext | ≤ 12000 base64url chars | the existing `sealedCiphertextLength` |
| Padding buckets | 256 · 1024 · 4096 · 9000 bytes | a line of chat looks like any other |
| Lookup tag | 8 bytes | collisions are a cheap retry, not a failure |
| Precomputed tags per chain | 256 | map lookup for the common case |
| Skipped message keys | 2000 per chain, 30 days | bounds derivation work and how long a frame stays deliverable |
| Prekey rotation | 30 days | |
| Epoch roll | membership change, 7 days, or 2000 frames | post-compromise security on a schedule |
| Conversation room | rotates per epoch and UTC day, ±1 day announced | clock skew |
| Invite code | 48 hours, single use | |
| Retention | keep · 24 h · 7 d · 30 d | per conversation, per side |
| Chat text | 4000 chars | the post limit (§4.1) |

## 18. Rollout

`prekeys` and `chat` are new types, and §4's rule is unforgiving: a client that does not
know a type rejects the message, **and then every later message of that log looks like a
gap**. A device publishing `prekeys` before every client accepts it would make its own log
unreadable to anyone running yesterday's build.

So, in order:

1. **Release 1** *(built)*: accept, store, replicate and ignore `prekeys` and `chat`.
   Nothing writes either. This is also when the `strands` store and the scoped
   `chave`/`cwant` frames land, unused.
2. **Release 2**: devices publish `prekeys`; sessions are established; `chat` is written.
3. Stage A can ship **before either**, because `dm` is already accepted everywhere.

*As built, release 1 is four things and no behaviour:*

- *`isChatBody` and the `prekeys` validator beside `isSealedBox` in
  [feed.js](../src/core/feed.js), so both types enter a log and replicate like any other
  message — which is the whole point: an unknown type makes every later message of that
  log look like a gap, and `test/stage-b.test.js` pins that a post written after a frame
  and a bundle still arrives. `views`, the feed, the conversation list and the backup
  derive nothing from either.*
- *A `prekeys` message is checked against its own device's signature at ingest
  (`bad prekey signature`), beside the `device` proof — the one claim in these bodies that
  can be checked without a session. `prekeyClaim` is exported so a bundle quoted into a
  contact code (§11) signs and verifies the same bytes.*
- *The `strands` object store at schema v4, with `loadStrand`, `putStrandMessage` and
  `deleteStrand` — strict durability, as for `messages`, because our own strand is a log we
  write. It lands now so that stage C needs no schema upgrade, and the browser test holds
  it to the property §3.2 asks for: a strand round-trips, is validated by the same
  `verifyMessage`, and appears in no clock, no author list and no view.*
- *The `chat` data channel (id 2, beside `gossip` and `blobs`) and the frames it will
  carry: `chave` / `cwant` as in §7, plus `cmsgs` by analogy with gossip's `msgs`, built
  and parsed by [strand-frames.js](../src/net/strand-frames.js). The clock chunking is
  gossip's, moved to [clock.js](../src/net/clock.js) and shared, so a strand clock
  outgrowing a frame is already handled. Nothing instantiates any of it; the channel is
  what had to land early, because a negotiated channel the other side never creates
  swallows every frame sent to it.*

Stage A conversations do not carry into stage B: a sealed-box history stays readable
locally, and the conversation re-establishes as a ratcheted session, shown as a session
reset (§13 here). Pretending otherwise would mean keeping the non-forward-secret path alive
for ever, which is the thing being fixed.

## 19. Tests

In the style of the suite already there — Node tests for `src/core` and `src/net`, browser
tests for the pipeline, end to end on the built app:

*Built for stage A, in `test/chat.test.js`: padding buckets and the round trip through
canonical JSON; a payload refused for every field it could get wrong, and an attachment
refused for every way its ciphertext could be mis-described; a box that opens for its
reader and its sender and for nobody else; a DM to yourself sealed once; two boxes of the
same text sharing nothing an observer could match; ciphertext stolen into another log
refused; a box addressed to someone else refused even when it opens; junk, non-JSON and
tampered boxes dropped; an attachment addressed by the hash of its ciphertext and not of
the picture, with a zoom key of its own, and a wrong key failing loudly; a message
reaching the other side with both sides seeing one conversation; a relaying stranger
holding ciphertext that names neither the text nor the recipient; unread counts and
reading them; requests, declining without publishing anything, and someone you follow
never being a request; writing refused with a reason when there is no key, no partner or
no room in a box, and the log not growing when it is; an attachment stored before the
message that names it and kept; a DM from a linked device attributed to its person even
when it arrives before the device link; nothing opened twice across a restart; a
conversation removed and not opened again; and the partners that go into `setWanted`.
In `test/e2e/app-scenario.js`: Alice writes Bob from his page and it stays out of every
feed; Carol replicates it and can read nothing of it; it arrives, is read, and is
answered, with the unread badge appearing and clearing; a message from someone Alice does
not follow waits as a request until she accepts it; and a conversation removed from one
device while the other's stays.*

For stages B and C:

- `crypto`: X3DH agreeing on both sides; a handshake refused for a bad prekey signature or
  a mismatched `AD`; ratchet chains agreeing through reordering, through a gap inside the
  skipped cap, and refusing past it; a message key unusable twice; tags matching only
  their own chain; header decryption failing on the wrong key; padding round-tripping to
  the exact bucket.
- `chat`: body validation, exact field sets, duplicate tags refused, 16 KB and entry caps;
  `from` not matching the log's identity refused after decryption; a frame relabelled into
  another conversation refused by `AD`. *The first three are built in
  `test/stage-b.test.js` and `test/feed.test.js`, together with what release 1 is really
  about: a log carrying both new types replicating whole, nothing in `views` or the
  conversation list changing because of them, a bundle signed by the wrong key refused,
  the strands store invisible to everything that reads the replicated logs, and the scoped
  frames chunking, batching and dropping junk.*
- `groups`: an epoch distributed to every device; a member added and removed, with the
  removed member unable to read the next epoch and the room hash changed; two concurrent
  membership changes merging by the §6.2 rule; a sender key held by one member failing to
  forge another's frame; causal order stable under arrival order; a clock naming a frame we
  lack reported as a gap.
- `strands`: a strand validated like a log and absent from `store.authors()`, from
  `clock()`, and from every name, count and feed `views` derives; a strand without a valid
  proof refused; strand ids never appearing in a global `hello`.
- `delivery`: delivered state derived from clocks alone; retention discarding plaintext and
  keys, after which the ciphertext does not open; a skipped key expiring.
- `backup`: history and attachments round-tripping; ratchet state deliberately absent; a
  restore producing a session reset rather than reusing keys.
- `spam`: a frame from outside the replication set never arriving; a first frame landing in
  requests with no images fetched; a contact code admitting exactly one; a blocked sender
  dropped before decryption.
- End to end (`test/e2e/`): two browsers exchanging a DM through a conversation room with
  no tracker in common for the global room; a three-browser group with one member offline
  receiving on return; an attachment that a fourth, non-member browser cannot fetch even
  knowing the hash.

## 20. Known limits

- **No anonymity and no deniability** (§1 here). The sender of every frame is public in
  stage A and B; signatures make authorship transferable in all three.
- **Stage C trades relays for privacy.** Only members carry a frame, so a conversation
  where nobody is reachable makes no progress (§3.2 here).
- **History is local plaintext, and the backup is the only copy** (§9 here).
- **A restore resets sessions**, by design, and says so.
- **No epoch consistency guarantee.** Concurrent membership changes merge by a rule, not by
  agreement; two members can briefly disagree about who is in a group. MLS exists to fix
  this and needs a delivery service we do not have.
- **Metadata about volume** survives stage A and B; only stage C removes it.
- **A removed device or member keeps what it already had.** Nothing can change that.
- **Group size is capped at 64.** This is not a design for a public channel; a channel
  wants a different shape — a log and followers, which Wisp already is.
- **No multi-device ratchet state sync**: each device is its own participant, so "seen on
  my phone" is not a thing any device can know about another.

## 21. Open decisions

- **§3's fork, taken early or late.** The recommendation is public log for stage A,
  strands for stage C. Going to strands immediately costs the free store-and-forward of
  stage A and delays DMs; staying in the public log for good makes private traffic a
  permanent public record of its own volume.
- ~~**Whether non-members may relay encrypted chat blobs** (§8 here).~~ *Settled for
  stage A: they may, because a blob is ciphertext whose hash lives only in a sealed
  payload, so relaying one teaches a stranger nothing (§8). The spam question stays open
  — nothing yet stops a peer being asked to store blobs it will never read, beyond the
  100 MB cache of §9, which evicts them like any other.*
- **Who may add to a group** (§6.2 here): any member, as proposed, or admins only. The
  first spreads a group fast and makes one careless member enough to leak it.
- ~~**Private follows** (§6, "not built yet") are a *prerequisite* for stage A.~~ *Built
  as `Rooms#converse`, for conversations only: the other person's logs are wanted from
  every peer and their room is never joined. The general "private follow" setting of §6
  is still not built.*
- ~~**MAX_RECIPIENTS = 8** in `crypto.js` caps stage A's group DMs at 8.~~ *Settled by
  building: stage A is one-to-one only, and group chat waits for stage C rather than
  arriving without a ratchet.*
- **Payload encoding**: CBOR would save perhaps 20% over JSON inside the ciphertext and
  adds the first dependency to `src/core`. Belongs with the stack question (§14).
- **Typing indicators and read receipts** cost a frame each and leak timing. Proposed:
  receipts off by default, typing indicators only within a conversation already open on
  both sides — or not at all.
