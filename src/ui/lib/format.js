// Pure formatting helpers for the interface.

export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "now", "5m", "3h", "2d", then a date. */
export function timeAgo(ts, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 45) return 'now';
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  if (seconds < 7 * 86400) return `${Math.round(seconds / 86400)}d`;
  return new Date(ts).toLocaleDateString();
}

/** A stable hue (0–359) for an id, so a person keeps their avatar colour everywhere. */
export function hueOf(id) {
  let hue = 0;
  for (const c of id) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return hue;
}

/** The first character of a name (whole emoji included), upper-cased; '?' without a name. */
export const initialOf = (name) => (name?.trim() ? Array.from(name.trim())[0].toUpperCase() : '?');

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
