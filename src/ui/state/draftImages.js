// Images attached to the post being written. Kept outside React so an image
// still encoding when you switch sections lands in the draft anyway.
//
// Item: { id, name, isGif, status: 'processing' | 'ready', prepared, previewUrl, alt }

import { useSyncExternalStore } from 'react';

let items = [];
const listeners = new Set();

function emit() {
  for (const fn of listeners) fn();
}

export const draftImages = {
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

export const useDraftImages = () => useSyncExternalStore(draftImages.subscribe, draftImages.get);
