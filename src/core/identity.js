// An identity is two keypairs: Ed25519 (signing; its public key is the user id)
// and X25519 (encryption; published in the signed profile). See DESIGN.md §3.
//
// On a linked device (§3.2) the signing key is the device's own and writes the
// device's log; the user id is the root key's, kept as `root`:
//   id      the person: the root public key, shown and followed
//   author  the log this browser writes: id on the main device, the device key elsewhere
//   isRoot  true on the main device (the one holding the root key)

import { generateSigningKeyPair, generateEncryptionKeyPair, exportPublicKey } from './crypto.js';
import { isAuthorId } from './feed.js';

const META_KEY = 'identity';

/**
 * @param {{ signing: CryptoKeyPair, encryption: CryptoKeyPair, root?: string }} keyPairs
 *   root: on a linked device, the id of the identity it belongs to.
 */
export async function identityFromKeyPairs(keyPairs) {
  const author = await exportPublicKey(keyPairs.signing.publicKey);
  const root = isAuthorId(keyPairs.root) && keyPairs.root !== author ? keyPairs.root : null;
  return Object.freeze({
    id: root ?? author,
    author,
    isRoot: !root,
    encryptionPublicKey: await exportPublicKey(keyPairs.encryption.publicKey),
    signingKey: keyPairs.signing.privateKey,
    encryptionKey: keyPairs.encryption.privateKey,
    keyPairs,
  });
}

export async function createIdentity() {
  return identityFromKeyPairs({
    signing: await generateSigningKeyPair(),
    encryption: await generateEncryptionKeyPair(),
  });
}

/** Load the identity kept in a backend's meta store, creating it on first run. */
export async function loadOrCreateIdentity(backend) {
  const stored = await backend.getMeta(META_KEY);
  if (stored) return identityFromKeyPairs(stored);
  const identity = await createIdentity();
  await saveIdentity(backend, identity.keyPairs);
  return identity;
}

/**
 * Make `keyPairs` the identity loaded from this backend from now on (a restore
 * or a device link replaces the old one). With `root`, this browser becomes a
 * device of that identity.
 */
export function saveIdentity(backend, keyPairs) {
  // CryptoKey objects are structured-cloneable, so IndexedDB stores them as-is.
  const { signing, encryption, root } = keyPairs;
  return backend.setMeta(META_KEY, root ? { signing, encryption, root } : { signing, encryption });
}
