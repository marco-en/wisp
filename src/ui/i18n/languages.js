// The languages the interface is translated into.
//
// `code` is the base subtag we match against the browser's preference list and
// keep in storage; `name` is the language's own name, so the menu is readable
// whatever language the interface is in; `dir` is the writing direction.
//
// Only base subtags: a browser asking for fr-CA, es-419 or zh-TW gets the one
// translation we have for that language. Adding a regional variant means
// adding a code here and a file in messages/.

export const LANGUAGES = Object.freeze([
  { code: 'en', name: 'English', dir: 'ltr' },
  { code: 'fr', name: 'Français', dir: 'ltr' },
  { code: 'it', name: 'Italiano', dir: 'ltr' },
  { code: 'es', name: 'Español', dir: 'ltr' },
  { code: 'zh', name: '中文', dir: 'ltr' },
  { code: 'ja', name: '日本語', dir: 'ltr' },
  { code: 'ar', name: 'العربية', dir: 'rtl' },
]);

/** The language English falls back to, and the one used when nothing matches. */
export const DEFAULT_LANGUAGE = 'en';

const BY_CODE = new Map(LANGUAGES.map((language) => [language.code, language]));

export const isLanguage = (code) => BY_CODE.has(code);

/** The entry for a code, or English. */
export const languageOf = (code) => BY_CODE.get(code) ?? BY_CODE.get(DEFAULT_LANGUAGE);

/** 'ltr' or 'rtl' for a language code. */
export const directionOf = (code) => languageOf(code).dir;

/**
 * The base subtag of a BCP 47 tag, lower-cased: 'fr-CA' → 'fr',
 * 'zh-Hans-CN' → 'zh'. Returns '' for anything that isn't a tag.
 */
export function baseSubtag(tag) {
  const base = String(tag ?? '')
    .trim()
    .split(/[-_]/)[0]
    .toLowerCase();
  return /^[a-z]{2,3}$/.test(base) ? base : '';
}
