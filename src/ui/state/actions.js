// Actions that write to your log. Errors are reported with a toast.

import { useCallback } from 'react';
import { useServices } from './services.jsx';
import { useToast } from './toast.jsx';

/** publish(type, body) → Promise<boolean>: signs and stores a message; false if it failed. */
export function usePublish() {
  const { store, identity } = useServices();
  const toast = useToast();
  return useCallback(
    async (type, body) => {
      try {
        await store.publish(identity, type, body);
        return true;
      } catch (err) {
        toast(`Could not publish: ${err.message}`, 'error');
        return false;
      }
    },
    [store, identity, toast],
  );
}
