# p2p-social

A serverless peer-to-peer social network that runs in the browser: WebRTC between
peers, IndexedDB for storage, WebCrypto for signatures and encryption. No build step,
no dependencies.

See [docs/DESIGN.md](docs/DESIGN.md) for the architecture.

## Status

Milestone 1 (core) is done: encoding, crypto, the signed message format, identity,
and the store. There is no UI or networking yet.

| Module | Purpose |
|--------|---------|
| [src/core/encoding.js](src/core/encoding.js) | base64url, UTF-8, canonical JSON, random ids |
| [src/core/crypto.js](src/core/crypto.js) | Ed25519 sign/verify, X25519 sealed boxes (hidden recipients), password encryption |
| [src/core/feed.js](src/core/feed.js) | Message format, per-type body schemas, `createMessage`, `verifyMessage` |
| [src/core/identity.js](src/core/identity.js) | Keypairs, load-or-create from a backend |
| [src/core/store.js](src/core/store.js) | Append-only logs with serialized writes; `publish`, `ingest`, `clock`, `entries` |
| [src/core/idb-backend.js](src/core/idb-backend.js) | IndexedDB persistence (browser) |
| [src/core/memory-backend.js](src/core/memory-backend.js) | In-memory persistence (tests) |

## Requirements

- Node 22+ for tests and the dev server.
- A browser with Ed25519 and X25519 in WebCrypto (current Chrome, Firefox and Safari).
- A secure context: `http://localhost` for development, HTTPS when deployed.

## Commands

```sh
npm test               # Node unit tests
npm run test:browser   # IndexedDB tests in headless Chrome (set CHROME_PATH if needed)
npm start              # static server on http://localhost:8080
```

The browser tests can also be run by hand: start the server and open
http://localhost:8080/test/browser/.
