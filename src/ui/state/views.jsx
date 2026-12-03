// Derived data (profiles, follows, likes, feeds), rebuilt once per batch of
// new messages and shared by every component through useViews().

import { createContext, useContext, useMemo } from 'react';
import { buildViews } from '../../core/views.js';
import { useServices } from './services.jsx';
import { useEmitterVersion } from './useEmitter.js';

const ViewsContext = createContext(null);

export function ViewsProvider({ children }) {
  const { store, identity } = useServices();
  const version = useEmitterVersion(store, ['message']);
  // `version` stands for the store's content, which changes in place.
  const views = useMemo(() => buildViews(store, identity.id), [store, identity, version]);
  return <ViewsContext.Provider value={views}>{children}</ViewsContext.Provider>;
}

/** @returns {ReturnType<typeof buildViews>} */
export function useViews() {
  const views = useContext(ViewsContext);
  if (!views) throw new Error('useViews() outside <ViewsProvider>');
  return views;
}
