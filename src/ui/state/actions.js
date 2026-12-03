// Actions that write to your log. Errors are reported with a toast.

import { useCallback } from 'react';
import { useServices } from './services.jsx';
import { useToast } from './toast.jsx';
import { useDeviceRole } from './devices.js';

/**
 * publish(type, body) → Promise<boolean>: signs and stores a message in the
 * log this device writes; false if it failed. A linked device can't change the
 * profile (only the root log's counts), and a removed one can't publish at all.
 */
export function usePublish() {
  const { store, identity } = useServices();
  const toast = useToast();
  const role = useDeviceRole();
  return useCallback(
    async (type, body) => {
      if (role === 'removed') {
        toast('This browser was removed from your devices: what you post here no longer shows as yours.', 'error');
        return false;
      }
      if (type === 'profile' && !identity.isRoot) {
        toast('Edit your profile on your main device.', 'error');
        return false;
      }
      try {
        await store.publish(identity, type, body);
        return true;
      } catch (err) {
        toast(`Could not publish: ${err.message}`, 'error');
        return false;
      }
    },
    [store, identity, toast, role],
  );
}
