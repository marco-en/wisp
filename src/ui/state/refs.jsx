// Logs the page is waiting for (DESIGN.md §4.3).
//
// A rewisped, quoted or answered post may be in a log this device doesn't
// hold. The placeholder standing in for it asks for that log here; while at
// least one placeholder is on screen, the Rooms service looks for peers who
// have it and every hello asks for it. Asking stops when the placeholders go,
// so a reference costs a lookup while it is being looked at, nothing after.

import { createContext, useContext, useEffect, useMemo, useRef } from 'react';
import { useServices } from './services.jsx';

const RefsContext = createContext(null);
const SETTLE_MS = 200; // one update for a whole render pass of placeholders

export function RefsProvider({ children }) {
  const { rooms } = useServices();
  const asking = useRef(new Map()); // log -> how many placeholders want it
  const timer = useRef(null);

  const value = useMemo(() => {
    const apply = () => {
      timer.current = null;
      rooms?.show([...asking.current.keys()]);
    };
    const change = (author, delta) => {
      const count = (asking.current.get(author) ?? 0) + delta;
      if (count > 0) asking.current.set(author, count);
      else asking.current.delete(author);
      timer.current ??= setTimeout(apply, SETTLE_MS);
    };
    return {
      want(author) {
        change(author, 1);
        return () => change(author, -1);
      },
    };
  }, [rooms]);

  useEffect(() => () => clearTimeout(timer.current), []);

  return <RefsContext.Provider value={value}>{children}</RefsContext.Provider>;
}

/** Ask for the log `author` writes while this component is on screen. */
export function useWantAuthor(author) {
  const refs = useContext(RefsContext);
  useEffect(() => (refs && author ? refs.want(author) : undefined), [refs, author]);
}
