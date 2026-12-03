// An identity is two keypairs: Ed25519 (signing; its public key is the user id)
// and X25519 (encryption; published in the signed profile). See DESIGN.md §3.

import { generateSigningKeyPair, generateEncryptionKeyPair, exportPublicKey } from './crypto.js';

const META_KEY = 'identity';

export async function identityFromKeyPairs(keyPairs) {
  return Object.freeze({
    id: await exportPublicKey(keyPairs.signing.publicKey),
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

/** Make `keyPairs` the identity loaded from this backend from now on (a restore replaces the old one). */
export function saveIdentity(backend, keyPairs) {
  // CryptoKey objects are structured-cloneable, so IndexedDB stores them as-is.
  return backend.setMeta(META_KEY, keyPairs);
}
