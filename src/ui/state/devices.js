// What this browser is to its identity (DESIGN.md §3.2).

import { useServices } from './services.jsx';
import { useViews } from './views.jsx';

/** 'main' (holds the root key), 'linked' (a device the root log lists), or 'removed' (one it no longer counts). */
export function useDeviceRole() {
  const { identity } = useServices();
  const views = useViews();
  if (identity.isRoot) return 'main';
  return views.devicesOf(identity.id).find((d) => d.key === identity.author)?.active ? 'linked' : 'removed';
}
