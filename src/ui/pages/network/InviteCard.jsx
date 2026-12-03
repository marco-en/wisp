// Invite codes: connect two browsers by swapping codes, with no server at all.
//
// The flow is a small state machine kept outside the component, so an invite
// in progress survives a visit to another section:
//   idle → creating → offer (show code, paste reply) → peer open/closed
//   idle → accepting (paste invite) → reply (show reply code) → peer open/closed

import { useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { useServices } from '../../state/services.jsx';
import { useEmitterVersion } from '../../state/useEmitter.js';
import { usePersistentState } from '../../state/usePersistentState.js';
import { CodeBox, Section } from '../../components/common.jsx';

const IDLE = { stage: 'idle' };

export function InviteCard() {
  const [flow, setFlow] = usePersistentState('invite', IDLE);
  return (
    <Section title="Invite codes" className="invite-card">
      <Typography color="text.secondary" sx={{ mb: 1.5 }}>
        Connect to someone directly, with no server at all: swap two codes over chat, email or anything else.
      </Typography>
      <InviteFlow flow={flow} setFlow={setFlow} />
    </Section>
  );
}

function InviteFlow({ flow, setFlow }) {
  const { network } = useServices();
  const reset = () => setFlow(IDLE);

  const create = async () => {
    setFlow({ stage: 'creating' });
    try {
      setFlow({ stage: 'offer', invite: await network.createInvite() });
    } catch (err) {
      setFlow({ stage: 'failed', error: `Could not create an invite: ${err.message}` });
    }
  };

  switch (flow.stage) {
    case 'creating':
      return <Typography color="text.secondary">Creating invite…</Typography>;
    case 'offer':
      return <OfferStep invite={flow.invite} onDone={reset} />;
    case 'accepting':
      return <AcceptStep onReply={(reply) => setFlow({ stage: 'reply', ...reply })} onCancel={reset} />;
    case 'reply':
      return <ReplyStep code={flow.code} peer={flow.peer} onDone={reset} />;
    case 'failed':
      return (
        <Stack spacing={1.5} sx={{ alignItems: 'flex-start' }}>
          <Alert severity="error" className="invite-status error">
            {flow.error}
          </Alert>
          <Button variant="outlined" onClick={reset}>
            Back
          </Button>
        </Stack>
      );
    default:
      return (
        <Stack direction="row" spacing={1}>
          <Button variant="contained" onClick={create}>
            Create invite
          </Button>
          <Button variant="outlined" onClick={() => setFlow({ stage: 'accepting' })}>
            I have an invite
          </Button>
        </Stack>
      );
  }
}

/** The inviter: show the invite code, then take the reply code. */
function OfferStep({ invite, onDone }) {
  const [reply, setReply] = useState('');
  const [error, setError] = useState(null);
  const [connecting, setConnecting] = useState(false);
  const peerState = usePeerState(invite.peer);

  const connect = async () => {
    setConnecting(true);
    setError(null);
    try {
      await invite.complete(reply);
    } catch (err) {
      setError(err.message);
      setConnecting(false);
    }
  };

  return (
    <Stack spacing={2}>
      <Step number={1} text="Send this invite code to the other person:">
        <CodeBox code={invite.code} />
      </Step>
      <Step number={2} text="Paste the reply code they send back:">
        <TextField
          name="reply"
          value={reply}
          onChange={(event) => setReply(event.target.value)}
          placeholder="Paste their reply code here"
          multiline
          minRows={3}
          fullWidth
          size="small"
          slotProps={{ htmlInput: { spellCheck: false } }}
        />
      </Step>
      <PeerOutcome state={peerState} onDone={onDone} pending={connecting ? 'Connecting…' : error} pendingError={!connecting && !!error}>
        <Button variant="contained" disabled={connecting || !reply.trim()} onClick={connect}>
          Connect
        </Button>
        <Button
          variant="outlined"
          onClick={() => {
            invite.cancel();
            onDone();
          }}
        >
          Cancel
        </Button>
      </PeerOutcome>
    </Stack>
  );
}

/** The invited person: paste the invite code to get a reply code. */
function AcceptStep({ onReply, onCancel }) {
  const { network } = useServices();
  const [code, setCode] = useState('');
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      onReply(await network.acceptInvite(code));
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Stack spacing={1.5}>
      <Typography>Paste the invite code you received:</Typography>
      <TextField
        name="invite"
        value={code}
        onChange={(event) => setCode(event.target.value)}
        placeholder="Paste the invite code here"
        multiline
        minRows={3}
        fullWidth
        size="small"
        slotProps={{ htmlInput: { spellCheck: false } }}
      />
      <Stack direction="row" spacing={1}>
        <Button variant="contained" disabled={busy || !code.trim()} onClick={accept}>
          Create reply code
        </Button>
        <Button variant="outlined" onClick={onCancel}>
          Cancel
        </Button>
      </Stack>
      {error && (
        <Alert severity="error" className="invite-status error">
          {error}
        </Alert>
      )}
    </Stack>
  );
}

/** The invited person: send the reply code back and wait. */
function ReplyStep({ code, peer, onDone }) {
  const peerState = usePeerState(peer);
  return (
    <Stack spacing={1.5}>
      <Typography>Send this reply code back to the person who invited you:</Typography>
      <CodeBox code={code} />
      <PeerOutcome state={peerState} onDone={onDone} pending="Waiting for them to paste your reply…">
        <Button
          variant="outlined"
          onClick={() => {
            peer.close();
            onDone();
          }}
        >
          Cancel
        </Button>
      </PeerOutcome>
    </Stack>
  );
}

/** Actions while the connection is pending; the result once it opened or failed. */
function PeerOutcome({ state, onDone, pending, pendingError = false, children }) {
  if (state === 'open') {
    return (
      <Stack spacing={1.5} sx={{ alignItems: 'flex-start' }}>
        <Alert severity="success" className="invite-status ok">
          Connected.
        </Alert>
        <Button variant="contained" onClick={onDone}>
          Done
        </Button>
      </Stack>
    );
  }
  if (state === 'closed') {
    return (
      <Stack spacing={1.5} sx={{ alignItems: 'flex-start' }}>
        <Alert severity="error" className="invite-status error">
          The connection was cancelled or could not be established.
        </Alert>
        <Button variant="outlined" onClick={onDone}>
          Start over
        </Button>
      </Stack>
    );
  }
  return (
    <Stack spacing={1.5}>
      <Stack direction="row" spacing={1}>
        {children}
      </Stack>
      {pending && (
        <Typography className={pendingError ? 'invite-status error' : 'invite-status'} color={pendingError ? 'error' : 'text.secondary'}>
          {pending}
        </Typography>
      )}
    </Stack>
  );
}

function Step({ number, text, children }) {
  return (
    <Stack spacing={0.75}>
      <Typography>
        <strong>{number}.</strong> {text}
      </Typography>
      {children}
    </Stack>
  );
}

/** 'connecting' | 'open' | 'closed', kept current. */
function usePeerState(peer) {
  useEmitterVersion(peer, ['open', 'close']);
  return peer.state;
}
