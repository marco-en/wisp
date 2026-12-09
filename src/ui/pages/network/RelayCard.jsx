// A relay (TURN) of the person's own, and whether to use nothing else.
// Saved with the profile; applies to connections made from then on.

import { useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { useServices } from '../../state/services.jsx';
import { useT } from '../../i18n/index.jsx';
import { errorMessage } from '../../i18n/errors.js';
import { Section } from '../../components/common.jsx';
import { parseTurnUrls, turnFaults, turnConfig, testRelay } from '../../../net/turn.js';

const same = (a, b) => a.urls === b.urls && a.username === b.username && a.credential === b.credential && a.relayOnly === b.relayOnly;

/**
 * A complaint from turn.js in the reader's language. An address's complaint is
 * two pieces — which address, and what is wrong with it — so the reason is
 * translated first and then put in the line.
 */
function faultText(t, fault) {
  const reason = fault.reason ? errorMessage(t, fault.reason) : null;
  const text = reason ? t('errors.turn.entry', { entry: fault.params.entry, reason }) : errorMessage(t, fault);
  return fault.detail ? `${text} ${fault.detail}` : text;
}

export function RelayCard() {
  const t = useT();
  const { network, settings, saveSettings } = useServices();
  const [form, setForm] = useState(() => ({ ...settings.turn }));
  const [saved, setSaved] = useState(false);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState(null); // { ok, message } for the values as they are now

  const { urls, errors } = parseTurnUrls(form.urls);
  const issues = turnFaults(form);
  // A relay is usable only once it has an address *and* credentials: without
  // both, a browser refuses the whole configuration (see turnIssues).
  const hasRelay = urls.length > 0 && issues.length === 0;
  const dirty = !same(form, settings.turn);

  const edit = (patch) => {
    setForm((previous) => ({ ...previous, ...patch }));
    setSaved(false);
    setTested(null); // it was the old values that were tested
  };

  // Tests the form, not what is saved, so credentials can be checked before
  // being kept. Always relay-only, whatever the switch says (see testRelay).
  const test = async () => {
    setTesting(true);
    setTested(null);
    try {
      setTested(await testRelay(form));
    } finally {
      setTesting(false);
    }
  };

  const apply = async () => {
    // relayOnly can't be saved on without a relay to send everything through:
    // 'relay' with no relay gathers no candidates and nothing would connect.
    const turn = { ...form, relayOnly: hasRelay && form.relayOnly };
    setForm(turn);
    settings.turn = turn;
    network.setIce(turnConfig(turn));
    await saveSettings(settings);
    setSaved(true);
  };

  return (
    <Section title={t('network.relay')} className="relay-settings">
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
        {t('network.relayDesc')}
      </Typography>

      <Stack spacing={1.5}>
        <TextField
          label={t('network.relayAddress')}
          name="turnUrls"
          value={form.urls}
          onChange={(event) => edit({ urls: event.target.value })}
          placeholder="turns:relay.example.com:443"
          helperText={t('network.relayAddressHelp')}
          multiline
          minRows={1}
          fullWidth
          size="small"
          spellCheck={false}
          error={errors.length > 0}
        />
        {issues.length > 0 && (
          <Alert severity="warning" className="relay-issues">
            {issues.map((issue) => (
              <Box key={issue.error}>{faultText(t, issue)}</Box>
            ))}
          </Alert>
        )}
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
          <TextField
            label={t('network.relayUserName')}
            name="turnUsername"
            value={form.username}
            onChange={(event) => edit({ username: event.target.value })}
            fullWidth
            size="small"
            autoComplete="off"
            spellCheck={false}
          />
          <TextField
            label={t('network.relayPassword')}
            name="turnCredential"
            type="password"
            value={form.credential}
            onChange={(event) => edit({ credential: event.target.value })}
            fullWidth
            size="small"
            autoComplete="new-password"
          />
        </Stack>

        <Box
          component="label"
          className="toggle"
          sx={{ display: 'flex', gap: 1.5, alignItems: 'flex-start', cursor: hasRelay ? 'pointer' : 'default' }}
        >
          <Switch
            name="turnRelayOnly"
            checked={hasRelay && form.relayOnly}
            disabled={!hasRelay}
            onChange={(event) => edit({ relayOnly: event.target.checked })}
            sx={{ mt: -0.5 }}
          />
          <Box>
            <Typography sx={{ fontWeight: 650 }} color={hasRelay ? 'text.primary' : 'text.disabled'}>
              {t('network.relayOnly')}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              {t('network.relayOnlyDesc')}
              {!hasRelay && t('network.relayOnlyNeeds')}
            </Typography>
          </Box>
        </Box>

        {tested && (
          <Alert
            severity={tested.ok ? 'success' : 'error'}
            className="relay-result"
            data-ok={String(tested.ok)}
            onClose={() => setTested(null)}
          >
            {tested.faults.map((f) => faultText(t, f)).join(' ')}
          </Alert>
        )}

        <Stack direction="row" spacing={1.5} alignItems="center">
          <Button className="relay-save" variant="contained" onClick={apply} disabled={!dirty || issues.length > 0}>
            {t('common.save')}
          </Button>
          <Button
            className="relay-test"
            variant="outlined"
            onClick={test}
            disabled={!hasRelay || testing}
            startIcon={testing ? <CircularProgress size={16} color="inherit" /> : null}
          >
            {t(testing ? 'network.testingRelay' : 'network.testRelay')}
          </Button>
          {saved && !dirty && (
            <Typography variant="body2" color="text.secondary">
              {t(
                !hasRelay ? 'network.relaySavedNone' : form.relayOnly ? 'network.relaySavedOnly' : 'network.relaySaved',
              )}
            </Typography>
          )}
          {dirty && (
            <Typography variant="body2" color="text.secondary">
              {t('network.notSaved')}
            </Typography>
          )}
        </Stack>
      </Stack>
    </Section>
  );
}
