// Your devices (DESIGN.md §3.2): the Devices card of your profile, the dialog
// in which the main device adds one, and the one in which a new browser links
// itself to an existing identity (offered by the welcome form).

import { useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import LinearProgress from '@mui/material/LinearProgress';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { LIMITS } from '../../core/feed.js';
import { CODE_LENGTH, PairingError, formatPairingCode, normalizePairingCode } from '../../net/pairing.js';
import { deviceNameFrom } from '../lib/format.js';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { useToast } from '../state/toast.jsx';
import { useDeviceRole } from '../state/devices.js';
import { CopyButton, Section } from './common.jsx';
import { monoFamily } from '../theme.js';

const dateOf = (ts) => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
/** Set before the reload that follows linking, so the linked page can say it worked. */
const linkedKey = (profileName) => `wisp/linked/${profileName}`;

/** The Devices card of #/me. */
export function DevicesSection() {
  const { identity, profileName } = useServices();
  const views = useViews();
  const toast = useToast();
  const role = useDeviceRole();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null); // a device

  useEffect(() => {
    if (sessionStorage.getItem(linkedKey(profileName)) === null) return;
    sessionStorage.removeItem(linkedKey(profileName));
    toast('This browser is now one of your devices.', 'success');
  }, [profileName, toast]);

  const devices = views.devicesOf(identity.id).filter((d) => d.active);
  const rows = [
    { key: identity.id, name: 'Main device', detail: 'Holds your main key', self: identity.isRoot },
    ...devices.map((d) => ({ ...d, detail: d.since ? `Added ${dateOf(d.since)}` : null, self: d.key === identity.author, removable: role === 'main' })),
  ];

  return (
    <Section title="Devices" className="devices">
      {role === 'removed' ? (
        <Alert severity="error" className="device-removed" sx={{ mb: 2 }}>
          This browser was removed from your devices on your main device. What you post here no longer shows as yours. To use it again,
          clear this site’s data and link it again.
        </Alert>
      ) : (
        <Typography sx={{ mb: 1.5 }}>
          {role === 'main'
            ? 'Use Wisp as yourself on your other phones and computers. Each device gets a key of its own; your posts, likes and follows from all of them show as yours.'
            : 'This browser is one of your devices. Your main device adds and removes devices, and your profile and backups are managed there.'}
        </Typography>
      )}
      <Stack component="ul" className="device-list" spacing={1} sx={{ listStyle: 'none', p: 0, m: 0, mb: role === 'main' ? 2 : 0 }}>
        {rows.map((row) => (
          <Stack component="li" key={row.key} direction="row" spacing={1.5} className="device" data-key={row.key} sx={{ alignItems: 'center' }}>
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography className="device-name" noWrap>
                {row.name}
                {row.self && <Chip label="This device" size="small" sx={{ ml: 1 }} />}
              </Typography>
              {row.detail && (
                <Typography variant="body2" color="text.secondary">
                  {row.detail}
                </Typography>
              )}
            </Box>
            {row.removable && (
              <Button size="small" color="error" className="device-remove" onClick={() => setRemoving(row)}>
                Remove
              </Button>
            )}
          </Stack>
        ))}
      </Stack>
      {role === 'main' && (
        <Button variant="contained" className="device-add" onClick={() => setAdding(true)}>
          Add a device
        </Button>
      )}
      {adding && <AddDeviceDialog onClose={() => setAdding(false)} />}
      {removing && <RemoveDeviceDialog device={removing} onClose={() => setRemoving(null)} />}
    </Section>
  );
}

/** Main device: enter the code a new device shows, and link it. */
function AddDeviceDialog({ onClose }) {
  const { devices } = useServices();
  const toast = useToast();
  const [code, setCode] = useState('');
  const [error, setError] = useState(null);
  const [waiting, setWaiting] = useState(false);
  const controller = useRef(null);
  useEffect(() => () => controller.current?.abort(), []);

  const submit = async (event) => {
    event.preventDefault();
    event.stopPropagation(); // the dialog is a portal: React would bubble this submit to an enclosing form
    if (waiting) return;
    if (!normalizePairingCode(code)) return setError(`The code has ${CODE_LENGTH} letters and digits, as the new device shows it.`);
    setError(null);
    setWaiting(true);
    controller.current = new AbortController();
    try {
      const added = await devices.add(code, { signal: controller.current.signal });
      toast(`${added.name} is now one of your devices.`, 'success');
      onClose();
    } catch (err) {
      if (controller.current?.signal.aborted) return;
      setError(err instanceof PairingError ? err.message : `Could not add the device: ${err?.message ?? err}`);
      setWaiting(false);
    }
  };

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm" className="device-add-dialog" slotProps={{ paper: { component: 'form', onSubmit: submit } }}>
      <DialogTitle>Add a device</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Typography>
            On the new phone or computer, open Wisp and choose <strong>Link to an existing account</strong> on the welcome page. It
            shows a code: enter it here. Keep both devices on this page until they have found each other.
          </Typography>
          <TextField
            autoFocus
            name="code"
            label="Code from the new device"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            disabled={waiting}
            autoComplete="off"
            slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: monoFamily, textTransform: 'uppercase' } } }}
          />
          {waiting && (
            <Box className="device-add-waiting">
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                Looking for the new device…
              </Typography>
              <LinearProgress />
            </Box>
          )}
          {error && (
            <Alert severity="error" className="device-add-error">
              {error}
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" variant="contained" className="device-add-submit" disabled={waiting || !code.trim()}>
          Link device
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function RemoveDeviceDialog({ device, onClose }) {
  const { devices } = useServices();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    setBusy(true);
    try {
      await devices.remove(device.key);
      toast(`${device.name} was removed.`, 'success');
    } catch (err) {
      toast(`Could not remove the device: ${err?.message ?? err}`, 'error');
    }
    onClose();
  };
  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="xs" className="device-remove-dialog">
      <DialogTitle>Remove {device.name}?</DialogTitle>
      <DialogContent>
        <Typography>
          What it posted so far stays. Anything it posts from now on won’t show as yours. Do this for a device you no longer use, or one
          that was lost or stolen.
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="contained" color="error" className="device-remove-confirm" onClick={remove} disabled={busy}>
          Remove
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/**
 * New browser: name this device, show a one-time code for the main device to
 * enter, and wait. Once linked, the page reloads as a device of that identity.
 */
export function LinkDeviceDialog({ onClose }) {
  const { devices, profileName } = useServices();
  const [name, setName] = useState(() => deviceNameFrom(navigator.userAgent));
  const [linking, setLinking] = useState(null); // { code, done, cancel }
  const [error, setError] = useState(null);
  const current = useRef(null);
  useEffect(() => () => current.current?.cancel(), []);

  const start = (event) => {
    event?.preventDefault();
    event?.stopPropagation(); // the dialog is a portal: React would bubble this submit to an enclosing form
    if (!name.trim()) return;
    setError(null);
    const attempt = devices.link(name.trim());
    current.current = attempt;
    setLinking(attempt);
    attempt.done.then(
      () => {
        current.current = null;
        sessionStorage.setItem(linkedKey(profileName), '1');
        location.hash = '#/me';
        location.reload();
      },
      (err) => {
        if (current.current !== attempt) return; // cancelled, or replaced by a new code
        current.current = null;
        setLinking(null);
        setError(err instanceof PairingError ? err.message : `Linking failed: ${err?.message ?? err}`);
      },
    );
  };

  const close = () => {
    const attempt = current.current;
    current.current = null;
    attempt?.cancel();
    onClose();
  };

  return (
    <Dialog open onClose={close} fullWidth maxWidth="sm" className="link-dialog" slotProps={{ paper: { component: 'form', onSubmit: start } }}>
      <DialogTitle>Link to an existing account</DialogTitle>
      <DialogContent>
        {!linking ? (
          <Stack spacing={2}>
            <Typography>
              Use the identity you already have on another device. That device stays your main device: it holds your main key and links
              this one. This browser gets a key of its own.
            </Typography>
            <TextField
              autoFocus
              name="device-name"
              label="Name of this device"
              helperText="Shown in your list of devices"
              value={name}
              onChange={(event) => setName(event.target.value)}
              slotProps={{ htmlInput: { maxLength: LIMITS.nameLength } }}
            />
          </Stack>
        ) : (
          <Stack spacing={2}>
            <Typography>
              On your main device, open <strong>Profile → Devices → Add a device</strong> and enter this code. It works once, for the next
              10 minutes.
            </Typography>
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', flexWrap: 'wrap' }} useFlexGap>
              <Typography
                className="link-code"
                component="code"
                sx={{ fontFamily: monoFamily, fontSize: { xs: '1.15rem', sm: '1.4rem' }, letterSpacing: '0.06em', userSelect: 'all' }}
              >
                {formatPairingCode(linking.code)}
              </Typography>
              <CopyButton text={formatPairingCode(linking.code)} size="small" />
            </Stack>
            <Box>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
                Waiting for your main device…
              </Typography>
              <LinearProgress />
            </Box>
          </Stack>
        )}
        {error && (
          <Alert severity="error" className="link-error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>Cancel</Button>
        {!linking && (
          <Button type="submit" variant="contained" className="link-start" disabled={!name.trim()}>
            {error ? 'Show a new code' : 'Show code'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
