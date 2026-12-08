// useState whose value survives the component unmounting (e.g. a draft post
// while you look at another section). Kept in memory for the page's lifetime.
//
// The value is stored as soon as it is set, not when React renders it: a
// composer that publishes and closes itself in the same breath (a reply
// dialog) would otherwise leave the text it just sent behind.

import { useCallback, useRef, useState } from 'react';

const memory = new Map();

export function usePersistentState(key, initial) {
  const [value, setValue] = useState(() => (memory.has(key) ? memory.get(key) : initial));
  const latest = useRef(value);
  const set = useCallback(
    (next) => {
      const resolved = typeof next === 'function' ? next(latest.current) : next;
      latest.current = resolved;
      memory.set(key, resolved);
      setValue(resolved);
    },
    [key],
  );
  return [value, set];
}
