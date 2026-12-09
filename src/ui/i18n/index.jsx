// The interface's language, for components.
//
//   const t = useT();                    t('nav.home'), t('shell.peers', { count: 3 })
//   const { rich } = useI18n();          rich('devices.addIntro') — <b>…</b> becomes <strong>
//   const { fmt } = useI18n();           fmt.timeAgo(ts), fmt.date(ts), fmt.size(bytes)
//   const { language, setLanguage } = useI18n();
//
// The language is resolved and its catalogue fetched before React renders
// (see loadI18n, called from main.jsx), so the first paint is already in the
// right language — no flash of English. Switching afterwards fetches the new
// catalogue and re-renders; the page is not reloaded, so a draft survives it.

import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { createTranslator } from './format.js';
import { createFormats } from './formats.js';
import { DEFAULT_LANGUAGE, directionOf } from './languages.js';
import { catalogueOf, en, loadCatalogue } from './messages/index.js';
import { languageForPage, saveLanguage } from './resolve.js';

const I18nContext = createContext(null);

/** Tell the document what it is in, so browsers hyphenate, speak and mirror it right. */
export function applyDocumentLanguage(language) {
  const root = globalThis.document?.documentElement;
  if (!root) return;
  root.lang = language;
  root.dir = directionOf(language);
}

/**
 * Resolve the language and fetch its catalogue. Call once, before rendering;
 * the result goes to <I18nProvider> and to anything (like a startup failure)
 * that has to be readable without the rest of the app.
 */
export async function loadI18n(options) {
  const language = languageForPage(options);
  applyDocumentLanguage(language);
  return { language, messages: await loadCatalogue(language) };
}

function bundleFor(language, messages) {
  const { t, parts } = createTranslator({
    language,
    messages,
    fallback: language === DEFAULT_LANGUAGE ? null : en,
  });
  return {
    language,
    direction: directionOf(language),
    t,
    /** The message as React children, with <b>…</b> turned into <strong>. */
    rich: (key, params) =>
      parts(key, params).map((part, i) => (typeof part === 'string' ? part : <strong key={i}>{part.bold}</strong>)),
    fmt: createFormats(language, t),
  };
}

/** A translator for code that runs outside React (a startup failure page). */
export const i18nFor = ({ language, messages }) => bundleFor(language, messages);

export function I18nProvider({ language: initial, messages: initialMessages, children }) {
  const [state, setState] = useState({ language: initial, messages: initialMessages });

  const setLanguage = useCallback(async (next) => {
    saveLanguage(next);
    applyDocumentLanguage(next);
    // A catalogue already in memory switches in this tick, so going back to a
    // language visited before doesn't flicker through English.
    setState({ language: next, messages: catalogueOf(next) ?? (await loadCatalogue(next)) });
  }, []);

  const value = useMemo(
    () => ({ ...bundleFor(state.language, state.messages), setLanguage }),
    [state.language, state.messages, setLanguage],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const i18n = useContext(I18nContext);
  if (!i18n) throw new Error('useI18n() outside <I18nProvider>');
  return i18n;
}

/** The translator alone: what most components need. */
export const useT = () => useI18n().t;
