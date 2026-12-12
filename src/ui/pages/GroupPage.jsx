// #/messages/<group id>: one group conversation (docs/MESSAGING.md §6.2, §6.3).
//
// A group id has the shape of an author id, because it is a SHA-256 too, so
// this and ConversationPage share one route; which screen you get is decided
// by whether the conversation has a group (App.jsx).
//
// What is different here, and why each difference is visible:
//
//   - **Order is causal, not chronological.** Every frame carries a vector
//     clock, and the order on screen is a topological sort of what those
//     clocks imply (causal.js). So the list can be stable while two members
//     disagree about the clock on the wall.
//   - **Delivery is a count, not a tick.** A clock that names our frame is a
//     member device that has read it; a group of twelve needs the number where
//     a 1:1 needs a tick, and no receipt is ever sent to produce it (§6.3).
//   - **A gap is a fact, not a guess.** A clock naming a frame we do not hold
//     says exactly that one is missing, so the screen says so instead of
//     showing a conversation with holes in it.
//   - **Membership is the encrypted state** (epochs.js), not a public list.
//     What this screen can show is the epoch this device holds, which is also
//     all it is allowed to act on.
//
// A group we have left keeps its history and loses its composer: the frames we
// read, we keep, and the next one is not ours to read (§6.2, §20).

import { useEffect, useRef, useState } from 'react';
import { Link as RouterLink, useNavigate } from 'react-router';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogContentText from '@mui/material/DialogContentText';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import MoreVertIcon from '@mui/icons-material/MoreVert';
import { useServices } from '../state/services.jsx';
import { useChats, useConversation } from '../state/chats.jsx';
import { useT } from '../i18n/index.jsx';
import { EmptyState } from '../components/common.jsx';
import { ChatComposer, MessageBubble } from '../components/chat.jsx';
import { GroupAvatar, GroupNotices, LeaveGroupDialog, MembersCard, RenameGroupDialog } from '../components/groups.jsx';

export function GroupPage({ id }) {
  const t = useT();
  const { chats } = useServices();
  const { scanning } = useChats();
  const conversation = useConversation(id);
  const { messages, state, group } = conversation;
  const end = useRef(null);

  // Opening a group reads it, on every change rather than only on mount: a
  // frame arriving while it is on screen must not leave a badge behind.
  useEffect(() => {
    chats.markRead(id);
  }, [chats, id, messages.length]);

  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);

  // A group forgotten from another tab, or one this build cannot read.
  if (!group) return <EmptyState>{t('groups.gone')}</EmptyState>;

  return (
    <Stack spacing={1.5} className="group-page conversation-page" data-group={id}>
      <Header group={group} />
      {state === 'request' && <GroupRequestBanner id={id} group={group} />}
      {state === 'declined' && (
        <Alert severity="info" className="declined">
          {t('groups.declinedNote')}
        </Alert>
      )}
      <GroupNotices conversation={conversation} />

      <Card className="card thread">
        <CardContent>
          {messages.length === 0 ? (
            <EmptyState>{t(scanning ? 'messages.reading' : 'groups.conversationEmpty')}</EmptyState>
          ) : (
            messages.map((message) => <MessageBubble key={message.id} message={message} inGroup />)
          )}
          <div ref={end} />
        </CardContent>
      </Card>
      {/* The members card sits above the composer and not below it: the
          composer is sticky to the bottom of the viewport, so anything after
          it would spend the whole scroll underneath it. */}
      <MembersCard group={group} />
      {group.isMember && <ChatComposer target={id} />}
    </Stack>
  );
}

function Header({ group }) {
  const t = useT();
  return (
    <Card className="card conversation-head group-head">
      <CardContent sx={{ py: 1.5 }}>
        <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center' }}>
          <IconButton component={RouterLink} to="/messages" aria-label={t('common.back')} size="small" className="back" sx={{ ml: -1 }}>
            <ArrowBackIcon />
          </IconButton>
          <GroupAvatar id={group.id} />
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography variant="h2" component="h1" className="group-name" sx={{ mb: 0 }}>
              {group.name}
            </Typography>
            <Typography variant="body2" color="text.secondary" className="group-meta">
              {t('groups.members', { count: group.members.length })}
              {group.isAdmin ? ` · ${t('groups.youAreAdmin')}` : ''}
            </Typography>
          </Box>
          <GroupMenu group={group} />
        </Stack>
      </CardContent>
    </Card>
  );
}

function GroupMenu({ group }) {
  const t = useT();
  const { chats } = useServices();
  const navigate = useNavigate();
  const [anchor, setAnchor] = useState(null);
  const [open, setOpen] = useState(null); // 'rename' | 'leave' | 'forget'

  const forget = async () => {
    setOpen(null);
    await chats.forget(group.id);
    navigate('/messages');
  };

  return (
    <>
      <IconButton aria-label={t('messages.more')} className="conversation-menu group-menu" onClick={(event) => setAnchor(event.currentTarget)}>
        <MoreVertIcon />
      </IconButton>
      <Menu open={Boolean(anchor)} anchorEl={anchor} onClose={() => setAnchor(null)}>
        {group.isMember && (
          <MenuItem
            className="rename"
            onClick={() => {
              setAnchor(null);
              setOpen('rename');
            }}
          >
            {t('groups.rename')}
          </MenuItem>
        )}
        {group.isMember && (
          <MenuItem
            className="leave"
            onClick={() => {
              setAnchor(null);
              setOpen('leave');
            }}
          >
            {t('groups.leave')}
          </MenuItem>
        )}
        <MenuItem
          className="forget"
          onClick={() => {
            setAnchor(null);
            setOpen('forget');
          }}
        >
          {t('messages.forget')}
        </MenuItem>
      </Menu>
      {open === 'rename' && <RenameGroupDialog group={group} onClose={() => setOpen(null)} />}
      {open === 'leave' && <LeaveGroupDialog group={group} onClose={() => setOpen(null)} onLeft={() => setOpen(null)} />}
      <Dialog open={open === 'forget'} onClose={() => setOpen(null)} className="forget-dialog">
        <DialogTitle>{t('groups.forgetTitle')}</DialogTitle>
        <DialogContent>
          <DialogContentText>{t(group.isMember ? 'groups.forgetTextMember' : 'groups.forgetText')}</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(null)}>{t('common.cancel')}</Button>
          <Button onClick={forget} color="error" variant="contained" className="forget-confirm">
            {t('messages.forget')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

/**
 * Being added to a group is the one way a stranger can put something in front
 * of you without writing to you, so it goes through the same gate as a first
 * message (§11). Declining is local and silent: nobody is told, and nothing of
 * the group's is fetched until it is accepted.
 */
function GroupRequestBanner({ id, group }) {
  const t = useT();
  const { chats } = useServices();
  return (
    <Alert
      severity="info"
      className="request-banner group-request"
      action={
        <Stack direction="row" spacing={1}>
          <Button size="small" className="decline" onClick={() => chats.decline(id)}>
            {t('messages.decline')}
          </Button>
          <Button size="small" variant="contained" className="accept" onClick={() => chats.accept(id)}>
            {t('messages.accept')}
          </Button>
        </Stack>
      }
    >
      {t('groups.requestNote', { name: group.name })}
    </Alert>
  );
}
