// Identity backup (docs/DESIGN.md §3.1): one password-encrypted file with your
// keys, your whole log and the images your posts show.
//
// The log travels with the keys so that a restored identity continues it: a
// browser that had the keys but not the log would start again at seq 1 and
// fork it (§4).
//
// File:
//   "WISPBAK1"                              8 bytes, ASCII
//   u32 length + header JSON                { kdf, iterations, salt, iv }
//   AES-256-GCM ciphertext of the payload   (key: PBKDF2-SHA256 of the password)
// Payload:
//   u32 length + manifest JSON, then each blob's bytes in manifest order
// Manifest:
//   { v: 1, createdAt, id, keys: { signing: { d, x }, encryption: { d, x } },
//     messages: [msg, …],          the own logs, each seq 1 to the latest: the root
//                                  log, then each device log it lists (§3.2)
//     blobs: [{ hash, bytes }, …] } every image version the log references and this browser holds
//
// Lengths are big-endian. Images stay binary: base64 inside JSON would make
// the file a third larger.

import { concatBytes, fromUtf8, isB64url, utf8 } from './encoding.js';
import { HASH_LENGTH, PBKDF2_ITERATIONS, decryptBytesWithPassword, encryptBytesWithPassword, exportKeyPairs, importKeyPairs } from './crypto.js';
import { identityFromKeyPairs, saveIdentity } from './identity.js';
import { imagesOf, variantsOf } from './images.js';
import { isAuthorId } from './feed.js';
import { linkDevices } from './devices.js';

const MAGIC = 'WISPBAK1';
const VERSION = 1;
const MAX_HEADER_BYTES = 4096;
const LAST_BACKUP_KEY = 'lastBackup';

export const BACKUP_EXTENSION = '.wisp';
export const MIN_PASSWORD_LENGTH = 8;
/** Larger files are refused before they are read: a browser tab can't comfortably hold more. */
export const MAX_BACKUP_BYTES = 512 * 1024 * 1024;

/**
 * A problem worth telling the person about. `code` says which problem, so the
 * interface can translate it (src/ui/i18n/errors.js); the message is the
 * English wording, which is what shows for a code a language has no entry for.
 */
export class BackupError extends Error {
  constructor(message, code = null, params = {}) {
    super(message);
    this.code = code;
    this.params = params;
  }
}

const damaged = () => new BackupError('This backup file is damaged or incomplete.', 'backup.damaged');

function withLength(bytes) {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}

/** Read a length-prefixed JSON value at `offset`: [value, the bytes after it]. Throws on anything malformed. */
function readJson(bytes, offset, maxLength = Infinity) {
  if (bytes.length < offset + 4) throw new Error('truncated');
  const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
  const end = offset + 4 + length;
  if (length > maxLength || end > bytes.length) throw new Error('bad length');
  return [JSON.parse(fromUtf8(bytes.subarray(offset + 4, end))), bytes.subarray(end)];
}

/** Every image version (display and zoom) the messages reference, each hash once, in log order. */
function imageHashes(messages) {
  const hashes = new Set();
  for (const msg of messages) {
    for (const image of imagesOf(msg)) for (const { hash } of variantsOf(image)) hashes.add(hash);
  }
  return [...hashes];
}

/**
 * Write a backup of `identity`: its keys, its logs from `store` (the root log
 * and its devices' logs), and the images they reference that `blobs` holds.
 * Only the main device holds the root key, so only it makes backups.
 *
 * @returns {Promise<{ bytes: Uint8Array, createdAt: number, seq: number, images: number, missingImages: number }>}
 *   seq: messages in the backup, all logs together (see messageCount);
 *   missingImages: referenced images this browser doesn't hold, left out.
 */
export async function createBackup({ identity, store, blobs = null, password, iterations = PBKDF2_ITERATIONS, now = Date.now() }) {
  if (!identity.isRoot) {
    throw new BackupError('Backups are made on your main device: this device doesn’t hold your main key.', 'backup.notMainDevice');
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new BackupError(`Use a password of at least ${MIN_PASSWORD_LENGTH} characters.`, 'backup.passwordTooShort', {
      min: MIN_PASSWORD_LENGTH,
    });
  }
  let keys;
  try {
    keys = await exportKeyPairs(identity.keyPairs);
  } catch {
    throw new BackupError("This browser won't export your keys, so they can't be backed up.", 'backup.keysNotExportable');
  }

  const messages = linkDevices(store)
    .logsOf(identity.id)
    .flatMap((author) => store.entries(author).map((entry) => entry.msg));
  const manifestBlobs = [];
  const parts = [];
  let missingImages = 0;
  for (const hash of imageHashes(messages)) {
    const bytes = await blobs?.get(hash, { touch: false });
    if (!bytes) {
      missingImages++;
      continue;
    }
    manifestBlobs.push({ hash, bytes: bytes.length });
    parts.push(bytes);
  }

  const manifest = { v: VERSION, createdAt: now, id: identity.id, keys, messages, blobs: manifestBlobs };
  const payload = concatBytes(withLength(utf8(JSON.stringify(manifest))), ...parts);
  const { params, ct } = await encryptBytesWithPassword(password, payload, iterations);
  const bytes = concatBytes(utf8(MAGIC), withLength(utf8(JSON.stringify(params))), ct);
  return { bytes, createdAt: now, seq: messages.length, images: manifestBlobs.length, missingImages };
}

/**
 * Decrypt and check a backup file. Changes nothing: pass the result to
 * restoreBackup().
 *
 * @returns {Promise<{ id, name, createdAt, keyPairs, messages, blobs: { hash, bytes: Uint8Array }[] }>}
 *   name: the display name in the backup's latest profile, or null.
 */
export async function openBackup(file, password) {
  const bytes = file instanceof Uint8Array ? file : new Uint8Array(file);
  if (bytes.length > MAX_BACKUP_BYTES) throw new BackupError('This file is too large to be a Wisp backup.', 'backup.tooLarge');
  if (bytes.length < MAGIC.length || fromAscii(bytes.subarray(0, MAGIC.length)) !== MAGIC) {
    throw new BackupError('This is not a Wisp backup file.', 'backup.notABackup');
  }

  let params, ct;
  try {
    [params, ct] = readJson(bytes, MAGIC.length, MAX_HEADER_BYTES);
  } catch {
    throw damaged();
  }
  let payload;
  try {
    payload = await decryptBytesWithPassword(password, params, ct);
  } catch {
    throw new BackupError('Wrong password, or the file is damaged.', 'backup.wrongPassword');
  }

  let manifest, blobBytes;
  try {
    [manifest, blobBytes] = readJson(payload, 0);
  } catch {
    throw damaged();
  }
  if (Number.isInteger(manifest?.v) && manifest.v > VERSION) {
    throw new BackupError(
      'This backup was made by a newer version of Wisp. Update this page (reload it) and try again.',
      'backup.newerVersion',
    );
  }
  const { id, createdAt, keys, messages, blobs } = manifest ?? {};
  // The root log, and the logs of the devices it lists.
  const authors = new Set([id]);
  if (Array.isArray(messages)) {
    for (const msg of messages) if (msg?.author === id && msg.type === 'device' && isAuthorId(msg.body?.key)) authors.add(msg.body.key);
  }
  const valid =
    manifest?.v === VERSION &&
    isAuthorId(id) &&
    Number.isSafeInteger(createdAt) &&
    Array.isArray(messages) &&
    messages.every((msg) => authors.has(msg?.author)) &&
    Array.isArray(blobs) &&
    blobs.every((b) => isB64url(b?.hash, HASH_LENGTH) && Number.isSafeInteger(b.bytes) && b.bytes >= 0) &&
    blobs.reduce((n, b) => n + b.bytes, 0) === blobBytes.length;
  if (!valid) throw damaged();

  let keyPairs;
  try {
    keyPairs = await importKeyPairs(keys);
  } catch {
    throw damaged();
  }
  if ((await identityFromKeyPairs(keyPairs)).id !== id) throw damaged();

  let offset = 0;
  const images = blobs.map(({ hash, bytes: length }) => {
    const slice = blobBytes.subarray(offset, offset + length);
    offset += length;
    return { hash, bytes: slice };
  });
  const profile = messages.findLast((msg) => msg.type === 'profile');
  const name = typeof profile?.body?.name === 'string' ? profile.body.name : null;
  return { id, name, createdAt, keyPairs, messages, blobs: images };
}

/**
 * Restore an opened backup into this browser: add its log and images, then
 * make its keys the identity loaded at the next start. The identity is
 * switched last, and only if the whole log was accepted, so a failure never
 * leaves keys without the log that goes with them.
 *
 * Messages are validated like any received from a peer. A log this browser
 * already holds a different version of (a fork) is refused.
 *
 * Restoring on a linked device makes it the main device of the restored
 * identity; its own device key is dropped.
 *
 * @returns {Promise<{ added: number, images: number }>}
 */
export async function restoreBackup(backup, { backend, store, blobs = null }) {
  const results = await store.ingestMany(backup.messages);
  const failed = results.find((r) => r.status !== 'added' && r.status !== 'duplicate');
  if (failed?.status === 'conflict') {
    throw new BackupError(
      "This browser already holds a different version of this identity's posts, so the backup can't be restored here without forking its log.",
      'backup.forked',
    );
  }
  if (failed) throw damaged();

  let images = 0;
  if (blobs) {
    blobs.pin(backup.blobs.map((b) => b.hash));
    for (const { hash, bytes } of backup.blobs) if (await blobs.put(hash, bytes)) images++;
  }
  await saveIdentity(backend, backup.keyPairs); // no `root`: this browser now holds the root key
  return { added: results.filter((r) => r.status === 'added').length, images };
}

/**
 * Backups for the identity of one browser profile, as the interface uses them.
 * `last` is { at, seq } of the latest backup made or restored here: when, and
 * how long the log was then.
 */
export async function createBackupService({ backend, store, blobs, identity, iterations = PBKDF2_ITERATIONS }) {
  let last = (await backend.getMeta(LAST_BACKUP_KEY)) ?? null;
  const remember = async (value) => {
    last = value;
    await backend.setMeta(LAST_BACKUP_KEY, value);
  };
  return {
    get last() {
      return last;
    },
    async create(password) {
      const result = await createBackup({ identity, store, blobs, password, iterations });
      await remember({ at: result.createdAt, seq: result.seq });
      return result;
    },
    open: (file, password) => openBackup(file, password),
    async restore(backup) {
      const result = await restoreBackup(backup, { backend, store, blobs });
      if (backup.id !== identity.id || !last || last.at < backup.createdAt) {
        await remember({ at: backup.createdAt, seq: backup.messages.length });
      }
      return result;
    },
  };
}

const fromAscii = (bytes) => String.fromCharCode(...bytes);
