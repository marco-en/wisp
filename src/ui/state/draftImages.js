// Images attached to something being written, one draft per key: 'post' for
// the main composer, 'reply:<id>' and 'quote:<id>' for a reply or a quote
// rewisp (DESIGN.md §4.3). Kept outside React so an image still encoding when
// you switch sections, or close the dialog, lands in its draft anyway.
//
// Item: { id, name, isGif, status: 'processing' | 'ready', prepared, previewUrl, alt }

import { useSyncExternalStore } from 'react';

const drafts = new Map(); // key -> the store below

function createDraft() {
  let items = [];
  const listeners = new Set();
  const emit = () => {
    for (const fn of listeners) fn();
  };
  return {
    get: () => items,

    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    add(item) {
      items = [...items, item];
      emit();
    },

    update(id, changes) {
      items = items.map((item) => (item.id === id ? { ...item, ...changes } : item));
      emit();
    },

    remove(id) {
      const item = items.find((i) => i.id === id);
      if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
      items = items.filter((i) => i.id !== id);
      emit();
    },

    /** Move an item by `delta` places (-1 earlier, +1 later). */
    move(id, delta) {
      const from = items.findIndex((i) => i.id === id);
      const to = from + delta;
      if (from < 0 || to < 0 || to >= items.length) return;
      const next = [...items];
      [next[from], next[to]] = [next[to], next[from]];
      items = next;
      emit();
    },

    clear() {
      for (const item of items) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      items = [];
      emit();
    },
  };
}

/** The image draft for a composer. The same key always gives the same store. */
export function draftImages(key = 'post') {
  let draft = drafts.get(key);
  if (!draft) drafts.set(key, (draft = createDraft()));
  return draft;
}

export function useDraftImages(key) {
  const draft = draftImages(key);
  return useSyncExternalStore(draft.subscribe, draft.get);
}
