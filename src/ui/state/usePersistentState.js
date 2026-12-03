// useState whose value survives the component unmounting (e.g. a draft post
// while you look at another section). Kept in memory for the page's lifetime.

import { useCallback, useState } from 'react';

const memory = new Map();

export function usePersistentState(key, initial) {
  const [value, setValue] = useState(() => (memory.has(key) ? memory.get(key) : initial));
  const set = useCallback(
    (next) =>
      setValue((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        memory.set(key, resolved);
        return resolved;
      }),
    [key],
  );
  return [value, set];
}
