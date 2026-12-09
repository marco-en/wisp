// Turning a message catalogue into finished text. No React here, so Node tests
// can check every rule.
//
// A message is either a string, or an object keyed by plural category when the
// wording depends on a count:
//
//   'nav.home':     'Home'
//   'shell.peers':  { one: '{count} peer', other: '{count} peers' }
//
// The category comes from Intl.PluralRules for the language, so Arabic gets its
// six forms and Chinese and Japanese get one, without the catalogue saying
// anything about which language needs what. A category the catalogue doesn't
// give falls back to `other`.
//
// Placeholders are `{name}`. A number is formatted for the language, so a count
// reads naturally in every script. `{{` and `}}` are literal braces.
//
// `<b>…</b>` marks the part of a message that should stand out. t() drops the
// markers; rich() returns React children with <strong> around that part, which
// is how a sentence can name a button in bold without the catalogue holding
// JSX.

import { DEFAULT_LANGUAGE } from './languages.js';

const PLACEHOLDER = /\{\{|\}\}|\{(\w+)\}/g;
const BOLD = /<b>([\s\S]*?)<\/b>/g;

const pluralRules = new Map();
const numberFormats = new Map();

function pluralCategory(language, count) {
  let rules = pluralRules.get(language);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(language);
    } catch {
      rules = new Intl.PluralRules(DEFAULT_LANGUAGE);
    }
    pluralRules.set(language, rules);
  }
  return rules.select(count);
}

/** A number in the language's own digits and grouping. */
export function formatNumber(language, value, options) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value);
  const key = options ? `${language}\u0000${JSON.stringify(options)}` : language;
  let format = numberFormats.get(key);
  if (!format) {
    try {
      format = new Intl.NumberFormat(language, options);
    } catch {
      format = new Intl.NumberFormat(DEFAULT_LANGUAGE, options);
    }
    numberFormats.set(key, format);
  }
  return format.format(value);
}

/**
 * The template for a key: the string, or the plural form matching `count`.
 * Returns null when the catalogue has no entry.
 */
export function templateOf(messages, key, params, language) {
  const entry = messages?.[key];
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return null;
  const count = params?.count;
  const category = typeof count === 'number' ? pluralCategory(language, count) : 'other';
  return entry[category] ?? entry.other ?? null;
}

/** Fill `{name}` placeholders from `params`; numbers get the language's digits. */
export function interpolate(template, params = {}, language = DEFAULT_LANGUAGE) {
  return template.replace(PLACEHOLDER, (match, name) => {
    if (match === '{{') return '{';
    if (match === '}}') return '}';
    if (!(name in params)) return match; // left visible: a missing value is a bug to see, not to hide
    const value = params[name];
    return typeof value === 'number' ? formatNumber(language, value) : String(value ?? '');
  });
}

/**
 * A translator over one catalogue, with another to fall back to.
 *
 * @param {object} options
 * @param {string} options.language   the language being shown
 * @param {object} options.messages   its catalogue
 * @param {object} [options.fallback] the catalogue for keys it is missing (English)
 * @param {Function} [options.onMissing] called with a key neither catalogue has
 */
export function createTranslator({ language, messages, fallback = null, onMissing = null }) {
  /** The finished text for a key. An unknown key comes back as the key itself. */
  const t = (key, params) => {
    const template =
      templateOf(messages, key, params, language) ??
      (fallback ? templateOf(fallback, key, params, DEFAULT_LANGUAGE) : null);
    if (template === null) {
      onMissing?.(key);
      return key;
    }
    return interpolate(template, params, language).replace(BOLD, '$1');
  };

  /**
   * The same text as `t`, split into plain strings and `{ bold: text }` parts.
   * The caller turns the bold parts into elements; this file stays free of JSX
   * so Node can test it.
   */
  const parts = (key, params) => {
    const text = (() => {
      const template =
        templateOf(messages, key, params, language) ??
        (fallback ? templateOf(fallback, key, params, DEFAULT_LANGUAGE) : null);
      if (template === null) {
        onMissing?.(key);
        return key;
      }
      return interpolate(template, params, language);
    })();

    const out = [];
    let from = 0;
    for (const match of text.matchAll(BOLD)) {
      if (match.index > from) out.push(text.slice(from, match.index));
      out.push({ bold: match[1] });
      from = match.index + match[0].length;
    }
    if (from < text.length) out.push(text.slice(from));
    return out;
  };

  return { t, parts, language };
}
