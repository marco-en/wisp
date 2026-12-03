# p2p-social

A serverless peer-to-peer social network that runs in the browser: WebRTC between
peers, IndexedDB for storage, WebCrypto for signatures and encryption. No build step,
no dependencies.

See [docs/DESIGN.md](docs/DESIGN.md) for the architecture.

## Try it

```sh
npm start        # http://localhost:8080
```

Opening `index.html` directly from disk doesn't work: browsers won't load JavaScript
modules from `file://`, so the page stays on "Starting…". Any static server will do
(`npm start`, `python3 -m http.server 8080`, or static hosting when deployed).

Open http://localhost:8080 and pick a name. To see two people talking on one machine,
open a second tab with its own identity: http://localhost:8080/?profile=bob. Tabs find
each other over BroadcastChannel; other machines are found through public WebTorrent
trackers, or connected directly with invite codes (Network section).

URL parameters:

| Parameter | Effect |
|-----------|--------|
| `?profile=<name>` | Separate identity and database (1–32 letters, digits, `-`, `_`) |
| `?trackers=<urls>` | Comma-separated `ws(s)://` tracker URLs instead of the public defaults |

To develop without touching public trackers, run a local one with `npm run tracker`
and open `http://localhost:8080/?trackers=ws://127.0.0.1:8000`.

## Status

Milestones 1–3 are done: signed logs, storage, WebRTC, gossip, discovery (trackers,
tabs, invite codes) and the UI (profile, posts, follow, like, people, network).
Per-author rooms (from milestone 5) are done too: following someone, or opening their
profile, joins a tracker room where everyone who has their posts meets, so an ID alone
is enough to find them.
Next: encrypted direct messages, blocking, and identity backup (milestone 4).

| Module | Purpose |
|--------|---------|
| [src/main.js](src/main.js) | Bootstrap: support checks, one-tab-per-profile lock, storage, networking, UI |
| [src/ui/app.js](src/ui/app.js) | The interface (hash-routed sections) |
| [src/ui/dom.js](src/ui/dom.js) | DOM helpers; user content only ever becomes text |
| [src/core/encoding.js](src/core/encoding.js) | base64url, UTF-8, canonical JSON, random ids |
| [src/core/crypto.js](src/core/crypto.js) | Ed25519 sign/verify, X25519 sealed boxes (hidden recipients), password encryption |
| [src/core/feed.js](src/core/feed.js) | Message format, per-type body schemas, `createMessage`, `verifyMessage` |
| [src/core/identity.js](src/core/identity.js) | Keypairs, load-or-create from a backend |
| [src/core/store.js](src/core/store.js) | Append-only logs with serialized writes; `publish`, `ingest`, `clock`, `entries` |
| [src/core/views.js](src/core/views.js) | Derived state: profiles, follows, followers, likes, feeds |
| [src/core/idb-backend.js](src/core/idb-backend.js) | IndexedDB persistence (browser) |
| [src/core/memory-backend.js](src/core/memory-backend.js) | In-memory persistence (tests) |
| [src/net/peer.js](src/net/peer.js) | One WebRTC connection: negotiated data channel, non-trickle ICE, send queue with backpressure |
| [src/net/swarm.js](src/net/swarm.js) | Gossip: `hello`/`want`/`msgs` frames, catch-up, live forwarding, gap repair, duplicate-connection resolution |
| [src/net/tracker-signaling.js](src/net/tracker-signaling.js) | Discovery through WebTorrent trackers |
| [src/net/local-signaling.js](src/net/local-signaling.js) | Discovery between tabs of one browser (BroadcastChannel) |
| [src/net/manual-signaling.js](src/net/manual-signaling.js) | Invite codes: compressed session descriptions to copy/paste |
| [src/net/network.js](src/net/network.js) | Wires discovery to the swarm; connection limit; global and per-author rooms, eviction; invite flow |
| [src/net/rooms.js](src/net/rooms.js) | Which author rooms to be in: own, viewed, followed, recently viewed; budget and grace period |

## Requirements

- Node 22+ for tests and the dev server.
- A browser with Ed25519 and X25519 in WebCrypto (current Chrome, Firefox and Safari).
- A secure context: `http://localhost` for development, HTTPS when deployed.

## Tests

```sh
npm test               # Node unit tests
npm run test:browser   # headless Chrome: IndexedDB, WebRTC, signaling, and an app scenario
                       # with two users (local mock tracker; add -- --screenshots <dir>)
npm run test:live      # two Chrome instances meet through the real public trackers (needs internet)
```

Set `CHROME_PATH` if Chrome isn't found. The browser unit tests can also be run by
hand: start the server and open http://localhost:8080/test/browser/.
