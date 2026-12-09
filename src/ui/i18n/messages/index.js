// English is part of the main bundle: it is the fallback for any key a
// translation is missing, so it always has to be there. Every other language is
// a chunk of its own, fetched when it is chosen (and at startup when it is the
// language already). One extra request on first use, and nothing in the bundle
// for the six languages a given person doesn't read.

import { messages as en } from './en.js';
import { DEFAULT_LANGUAGE } from '../languages.js';

const loaders = {
  fr: () => import('./fr.js'),
  it: () => import('./it.js'),
  es: () => import('./es.js'),
  zh: () => import('./zh.js'),
  ja: () => import('./ja.js'),
  ar: () => import('./ar.js'),
};

const loaded = new Map([[DEFAULT_LANGUAGE, en]]);

export { en };

/** The catalogue already in memory, or null. */
export const catalogueOf = (language) => loaded.get(language) ?? null;

/**
 * A language's catalogue. English back if the chunk can't be fetched (an
 * offline reload, say): the interface stays readable rather than breaking.
 */
export async function loadCatalogue(language) {
  const already = loaded.get(language);
  if (already) return already;
  const load = loaders[language];
  if (!load) return en;
  try {
    const { messages } = await load();
    loaded.set(language, messages);
    return messages;
  } catch {
    return en;
  }
}
