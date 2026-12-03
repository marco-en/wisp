// Edit your profile; with `welcome`, the onboarding form shown before you have one.
// On a linked device the profile is read-only: it lives in the root log, which
// only the main device writes (DESIGN.md §3.2).

import { useState } from 'react';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { LIMITS } from '../../core/feed.js';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { usePublish } from '../state/actions.js';
import { useToast } from '../state/toast.jsx';
import { RestoreDialog } from './Backup.jsx';
import { LinkDeviceDialog } from './Devices.jsx';

export function ProfileForm({ welcome = false }) {
  const { identity } = useServices();
  const views = useViews();
  const publish = usePublish();
  const toast = useToast();
  const current = views.profiles.get(identity.id);
  const [name, setName] = useState(current?.name ?? '');
  const [bio, setBio] = useState(current?.bio ?? '');
  const [busy, setBusy] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [linking, setLinking] = useState(false);

  if (!identity.isRoot) return <LinkedProfile name={current?.name} bio={current?.bio} />;

  const submit = async (event) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;
    const body = { name: trimmedName, enc: identity.encryptionPublicKey };
    if (bio.trim()) body.bio = bio.trim();
    setBusy(true);
    const ok = await publish('profile', body);
    setBusy(false);
    if (ok && !welcome) toast('Profile saved.', 'success');
  };

  return (
    <Card component="form" className={welcome ? 'card profile-form welcome' : 'card profile-form'} onSubmit={submit}>
      <CardContent>
        {welcome ? (
          <>
            <Typography variant="h1" gutterBottom>
              Welcome to Wisp
            </Typography>
            <Typography sx={{ mb: 2 }}>
              There is no account and no server. Your identity is a key pair created in this browser, and posts travel directly
              between browsers. Pick a name so people recognize you.
            </Typography>
          </>
        ) : (
          <Typography variant="h2" component="h2" sx={{ mb: 2 }}>
            Your profile
          </Typography>
        )}
        <Stack spacing={2}>
          <TextField
            name="name"
            label="Name"
            required
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Your name"
            autoComplete="nickname"
            slotProps={{ htmlInput: { maxLength: LIMITS.nameLength } }}
          />
          <TextField
            name="bio"
            label="Bio"
            value={bio}
            onChange={(event) => setBio(event.target.value)}
            placeholder="A few words about you (optional)"
            multiline
            minRows={3}
            slotProps={{ htmlInput: { maxLength: LIMITS.bioLength } }}
          />
          <Stack direction="row" spacing={1} useFlexGap sx={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
            {welcome && (
              <>
                <Button className="link-open" onClick={() => setLinking(true)}>
                  Link to an existing account
                </Button>
                <Button className="restore-open" onClick={() => setRestoring(true)}>
                  Restore from a backup
                </Button>
              </>
            )}
            <Button type="submit" variant="contained" disabled={busy}>
              {welcome ? 'Create profile' : 'Save'}
            </Button>
          </Stack>
        </Stack>
      </CardContent>
      {restoring && <RestoreDialog onClose={() => setRestoring(false)} />}
      {linking && <LinkDeviceDialog onClose={() => setLinking(false)} />}
    </Card>
  );
}

/** Your profile as shown on a linked device, where it can't be edited. */
function LinkedProfile({ name, bio }) {
  return (
    <Card className="card profile-form linked">
      <CardContent>
        <Typography variant="h2" component="h2" sx={{ mb: 1 }}>
          Your profile
        </Typography>
        <Typography className="profile-name" sx={{ fontWeight: 600 }}>
          {name ?? 'No profile yet'}
        </Typography>
        {bio && <Typography sx={{ whiteSpace: 'pre-wrap' }}>{bio}</Typography>}
        <Typography color="text.secondary" variant="body2" sx={{ mt: 1 }}>
          Edit your profile on your main device.
        </Typography>
      </CardContent>
    </Card>
  );
}
