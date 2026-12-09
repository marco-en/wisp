// Pure formatting helpers for the interface. Anything whose wording depends on
// the language lives in src/ui/i18n instead: counts go through the translator's
// plural forms, and times and sizes through createFormats().

/** A stable hue (0–359) for an id, so a person keeps their avatar colour everywhere. */
export function hueOf(id) {
  let hue = 0;
  for (const c of id) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return hue;
}

/** The first character of a name (whole emoji included), upper-cased; '?' without a name. */
export const initialOf = (name) => (name?.trim() ? Array.from(name.trim())[0].toUpperCase() : '?');

/**
 * A default name for this device, from its user agent: "Firefox on Android",
 * "Safari on iPhone"… Browser and system names are product names and stay as
 * they are; `t`, when given, translates what joins them and the fallback.
 */
export function deviceNameFrom(userAgent = '', t = null) {
  const browser = [
    [/Edg\//, 'Edge'],
    [/OPR\//, 'Opera'],
    [/Firefox\/|FxiOS/, 'Firefox'],
    [/Chrome\/|CriOS/, 'Chrome'],
    [/Safari\//, 'Safari'],
  ].find(([re]) => re.test(userAgent))?.[1];
  const system = [
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/CrOS/, 'ChromeOS'],
    [/Mac OS X|Macintosh/, 'Mac'],
    [/Windows/, 'Windows'],
    [/Linux/, 'Linux'],
  ].find(([re]) => re.test(userAgent))?.[1];
  if (browser && system) return t ? t('devices.nameOn', { browser, system }) : `${browser} on ${system}`;
  return browser ?? system ?? (t ? t('devices.newDevice') : 'New device');
}

export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?'"*_~]$/;
const CLOSERS = { ')': '(', ']': '[', '}': '{' };

/** Drop punctuation that ends the sentence rather than the URL, and closing brackets without an opener. */
function trimUrl(raw) {
  let url = raw;
  for (;;) {
    const last = url.at(-1);
    if (TRAILING_PUNCTUATION.test(last)) {
      url = url.slice(0, -1);
    } else if (CLOSERS[last] && url.split(CLOSERS[last]).length < url.split(last).length) {
      url = url.slice(0, -1);
    } else {
      return url;
    }
  }
}

/**
 * Splits post text into plain strings and links: [{ text }, { text, href }, …].
 * Only http(s) links are produced, since post text comes from other peers.
 */
export function splitLinks(text) {
  const parts = [];
  let from = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0]);
    let href;
    try {
      const parsed = new URL(/^www\./i.test(url) ? `https://${url}` : url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') href = parsed.href;
    } catch {}
    if (!href) continue;
    if (match.index > from) parts.push({ text: text.slice(from, match.index) });
    parts.push({ text: url, href });
    from = match.index + url.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
