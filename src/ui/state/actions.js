// Actions that write to your log. Errors are reported with a toast.

import { useCallback } from 'react';
import { useServices } from './services.jsx';
import { useToast } from './toast.jsx';
import { useDeviceRole } from './devices.js';
import { useT } from '../i18n/index.jsx';

/**
 * publish(type, body) → Promise<boolean>: signs and stores a message in the
 * log this device writes; false if it failed. A linked device can't change the
 * profile (only the root log's counts), and a removed one can't publish at all.
 */
export function usePublish() {
  const t = useT();
  const { store, identity } = useServices();
  const toast = useToast();
  const role = useDeviceRole();
  return useCallback(
    async (type, body) => {
      if (role === 'removed') {
        toast(t('actions.removedDevice'), 'error');
        return false;
      }
      if (type === 'profile' && !identity.isRoot) {
        toast(t('actions.editOnMain'), 'error');
        return false;
      }
      try {
        await store.publish(identity, type, body);
        return true;
      } catch (err) {
        toast(t('actions.couldNotPublish', { reason: err.message }), 'error');
        return false;
      }
    },
    [store, identity, toast, role, t],
  );
}
