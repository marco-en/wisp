// Backup and restore of your identity (DESIGN.md §3.1): the Backup section of
// your profile, and the restore dialog, also offered by the welcome form.

import { useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { BACKUP_EXTENSION, BackupError, MAX_BACKUP_BYTES, MIN_PASSWORD_LENGTH } from '../../core/backup.js';
import { shortId } from '../../core/views.js';
import { messageCount } from '../../core/devices.js';
import { plural } from '../lib/format.js';
import { useMe, useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { useToast } from '../state/toast.jsx';
import { Section } from './common.jsx';

const dateOf = (ts) => new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
const messageOf = (err, prefix) => (err instanceof BackupError ? err.message : `${prefix}: ${err?.message ?? err}`);
/** Set before the reload that follows a restore, so the restored page can say it worked. */
const restoredKey = (profileName) => `wisp/restored/${profileName}`;

/** Hand `bytes` to the browser as a downloaded file. */
function saveFile(bytes, name) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function backupFileName(id, ts) {
  const d = new Date(ts);
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return `wisp-backup-${shortId(id)}-${day}${BACKUP_EXTENSION}`;
}

/** The Backup card of #/me: state of the last backup, download, restore. */
export function BackupSection() {
  const { backups, store, profileName, identity } = useServices();
  const me = useMe();
  useViews(); // re-render when the log grows, so "out of date" shows
  const toast = useToast();
  const [dialog, setDialog] = useState(null); // 'backup' | 'restore' | null

  useEffect(() => {
    if (sessionStorage.getItem(restoredKey(profileName)) === null) return;
    sessionStorage.removeItem(restoredKey(profileName));
    toast('Identity restored from the backup.', 'success');
  }, [profileName, toast]);

  if (!identity.isRoot) {
    return (
      <Section title="Backup" className="backup">
        <Typography className="backup-status">
          Backups are made on your main device, which holds your main key. A backup holds what you posted from every device.
        </Typography>
      </Section>
    );
  }

  const last = backups.last;
  const seq = messageCount(store, me);
  let status = 'No backup yet. If this browser’s data is lost, so is your identity.';
  if (last && seq > last.seq) status = `Last backup: ${dateOf(last.at)}. You have posted, liked or followed since, so it is out of date.`;
  else if (last) status = `Last backup: ${dateOf(last.at)}. It is up to date.`;

  return (
    <Section title="Backup" className="backup">
      <Typography sx={{ mb: 1 }}>
        A backup file holds your keys, your posts, likes and follows, and your images, encrypted with a password you choose. Use it to
        get your identity back if this browser’s data is lost, or to move it to another device.
      </Typography>
      <Typography color="text.secondary" variant="body2" className="backup-status" sx={{ mb: 2 }}>
        {status}
      </Typography>
      <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap' }}>
        <Button variant="contained" className="backup-open" onClick={() => setDialog('backup')}>
          Download backup
        </Button>
        <Button variant="outlined" className="restore-open" onClick={() => setDialog('restore')}>
          Restore from a backup
        </Button>
      </Stack>
      {dialog === 'backup' && <BackupDialog onClose={() => setDialog(null)} />}
      {dialog === 'restore' && <RestoreDialog onClose={() => setDialog(null)} />}
    </Section>
  );
}

function BackupDialog({ onClose }) {
  const { backups } = useServices();
  const me = useMe();
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    event.stopPropagation(); // the dialog is a portal: React would bubble this submit to an enclosing form
    if (password.length < MIN_PASSWORD_LENGTH) return setError(`Use at least ${MIN_PASSWORD_LENGTH} characters.`);
    if (password !== confirm) return setError('The two passwords are different.');
    setError(null);
    setBusy(true);
    try {
      const result = await backups.create(password);
      saveFile(result.bytes, backupFileName(me, result.createdAt));
      const missing = result.missingImages ? ` ${plural(result.missingImages, 'image')} of your posts ${result.missingImages === 1 ? 'is' : 'are'} not in this browser and could not be included.` : '';
      toast(`Backup downloaded. Keep it somewhere other than this device.${missing}`, missing ? 'warning' : 'success');
      onClose();
    } catch (err) {
      setError(messageOf(err, 'Could not make the backup'));
      setBusy(false);
    }
  };

  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm" className="backup-dialog" slotProps={{ paper: { component: 'form', onSubmit: submit } }}>
      <DialogTitle>Download a backup</DialogTitle>
      <DialogContent>
        <Typography sx={{ mb: 2 }}>
          Choose a password to encrypt the file. Anyone with the file and the password can post as you, and a forgotten password can’t be
          recovered: a long phrase you will remember works best.
        </Typography>
        <Stack spacing={2}>
          <TextField
            autoFocus
            type="password"
            name="password"
            label="Password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            helperText={`At least ${MIN_PASSWORD_LENGTH} characters`}
          />
          <TextField
            type="password"
            name="confirm"
            label="Repeat the password"
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => setConfirm(event.target.value)}
          />
          {error && (
            <Alert severity="error" className="backup-error">
              {error}
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" variant="contained" className="backup-submit" disabled={busy}>
          {busy ? 'Encrypting…' : 'Download'}
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/**
 * Pick a backup file and its password, see whose identity it holds, then
 * restore it. The page reloads with the restored identity.
 */
export function RestoreDialog({ onClose }) {
  const { backups, store, profileName } = useServices();
  const me = useMe();
  const views = useViews();
  const [file, setFile] = useState(null);
  const [password, setPassword] = useState('');
  const [opened, setOpened] = useState(null); // the decrypted backup, once checked
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const input = useRef(null);

  const pick = (event) => {
    const chosen = event.target.files?.[0] ?? null;
    event.target.value = ''; // choosing the same file again still fires change
    setError(chosen && chosen.size > MAX_BACKUP_BYTES ? 'This file is too large to be a Wisp backup.' : null);
    setFile(chosen && chosen.size <= MAX_BACKUP_BYTES ? chosen : null);
  };

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      setOpened(await backups.open(new Uint8Array(await file.arrayBuffer()), password));
    } catch (err) {
      setError(messageOf(err, 'Could not read the backup'));
    }
    setBusy(false);
  };

  const restore = async () => {
    setBusy(true);
    setError(null);
    try {
      await backups.restore(opened);
      sessionStorage.setItem(restoredKey(profileName), '1');
      location.hash = '#/me';
      location.reload();
    } catch (err) {
      setError(messageOf(err, 'Could not restore the backup'));
      setBusy(false);
    }
  };

  const submit = (event) => {
    event.preventDefault();
    event.stopPropagation(); // the dialog is a portal: React would bubble this submit to an enclosing form
    if (busy) return;
    if (opened) restore();
    else if (file && password) open();
  };

  const sameIdentity = opened?.id === me;
  const current = views.profiles.get(me);
  const ownMessages = messageCount(store, me);

  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm" className="restore-dialog" slotProps={{ paper: { component: 'form', onSubmit: submit } }}>
      <DialogTitle>Restore from a backup</DialogTitle>
      <DialogContent>
        {!opened ? (
          <Stack spacing={2}>
            <Typography>Choose a backup file downloaded from Wisp, and enter the password it was made with.</Typography>
            <input ref={input} type="file" className="restore-file" hidden onChange={pick} />
            <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', minWidth: 0 }}>
              <Button variant="outlined" onClick={() => input.current.click()} disabled={busy} sx={{ flex: 'none' }}>
                Choose file
              </Button>
              <Typography color="text.secondary" noWrap className="restore-file-name">
                {file ? file.name : 'No file chosen'}
              </Typography>
            </Stack>
            <TextField
              type="password"
              name="password"
              label="Password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Stack>
        ) : (
          <Stack spacing={2} className="restore-summary">
            <Typography>
              Backup of <strong>{opened.name ?? 'an unnamed identity'}</strong> ({shortId(opened.id)}), made on {dateOf(opened.createdAt)}:{' '}
              {plural(opened.messages.filter((m) => m.type === 'post').length, 'post')} and {plural(opened.blobs.length, 'image')}.
            </Typography>
            {sameIdentity ? (
              <Typography>This is the identity already in this browser. Restoring adds whatever in the backup is missing here.</Typography>
            ) : (
              <>
                {ownMessages > 0 && (
                  <Alert severity="warning" className="restore-replaces">
                    This replaces the identity in this browser, {current?.name ?? 'unnamed'} ({shortId(me)}). Download a backup of it first if
                    you want to keep it: without one it is lost.
                  </Alert>
                )}
                <Typography>
                  Use an identity on one device at a time: after restoring, stop using it in the browser this backup came from. If you posted
                  from there after {dateOf(opened.createdAt)}, wait until those posts appear here before you post, so the two devices don’t write
                  conflicting versions of your log.
                </Typography>
              </>
            )}
          </Stack>
        )}
        {error && (
          <Alert severity="error" className="restore-error" sx={{ mt: 2 }}>
            {error}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        {opened ? (
          <Button type="submit" variant="contained" className="restore-confirm" disabled={busy} color={ownMessages > 0 && !sameIdentity ? 'warning' : 'primary'}>
            {busy ? 'Restoring…' : ownMessages > 0 && !sameIdentity ? 'Replace and restore' : 'Restore'}
          </Button>
        ) : (
          <Button type="submit" variant="contained" className="restore-submit" disabled={busy || !file || !password}>
            {busy ? 'Decrypting…' : 'Open backup'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}
