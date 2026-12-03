// Short notices at the bottom of the screen: const toast = useToast(); toast('Saved.', 'success').

import { createContext, useCallback, useContext, useState } from 'react';
import Snackbar from '@mui/material/Snackbar';
import Alert from '@mui/material/Alert';

const ToastContext = createContext(() => {});
const TOAST_MS = 4000;

export function ToastProvider({ children }) {
  const [toast, setToast] = useState(null); // { text, kind, key }
  const [open, setOpen] = useState(false);

  /** kind: 'info' | 'success' | 'warning' | 'error' */
  const show = useCallback((text, kind = 'info') => {
    setToast({ text, kind, key: Date.now() });
    setOpen(true);
  }, []);

  const close = (_event, reason) => reason !== 'clickaway' && setOpen(false);

  return (
    <ToastContext.Provider value={show}>
      {children}
      <Snackbar
        key={toast?.key}
        open={open}
        autoHideDuration={TOAST_MS}
        onClose={close}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
        sx={{ bottom: { xs: 80, md: 24 } }}
      >
        <Alert onClose={close} severity={toast?.kind ?? 'info'} variant="filled" className="toast" sx={{ width: '100%' }}>
          {toast?.text}
        </Alert>
      </Snackbar>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);
