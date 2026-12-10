// Translating the errors that come from src/core and src/net.
//
// Those layers are plain ES modules with no dependencies, loaded directly by
// Node tests (DESIGN.md §14), and they know nothing about the interface or its
// language. So an error they raise for the person to read carries two things: a
// `code` naming which error it is (`backup.wrongPassword`, `pairing.noAnswer`),
// and its English `message`. The interface translates the code; the message is
// what a Node test asserts on, and what shows if a catalogue has no entry for
// that code yet.
//
// An error with no code at all — one from the browser, say — is shown as it
// came, because inventing a translation for it would hide what happened.

/** The message for an error, translated when it says which error it is. */
export function errorMessage(t, err) {
  const fallback = err?.message ?? String(err ?? '');
  if (!err?.code) return fallback;
  const key = `errors.${err.code}`;
  const text = t(key, err.params);
  return text === key ? fallback : text; // t() gives the key back for one it doesn't have
}

/** errorMessage for a reason that came out of src/net/turn.js as `{ code, params, message }`. */
export function reasonMessage(t, reason) {
  if (typeof reason === 'string') return reason;
  return errorMessage(t, reason);
}

export { errorMessage as imageMessage, errorMessage as chatMessage };
