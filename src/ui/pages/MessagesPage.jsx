// #/messages: the conversations this device holds, and the requests waiting.
//
// A DM is a message in its sender's own log (docs/MESSAGING.md), so a
// conversation only exists here once that log has arrived — which is why a
// first message from someone outside your social distance can take a while,
// and why there is nothing to retry.

import { Fragment } from 'react';
import { Link as RouterLink } from 'react-router';
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Divider from '@mui/material/Divider';
import ListItemButton from '@mui/material/ListItemButton';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import ImageOutlinedIcon from '@mui/icons-material/ImageOutlined';
import { useViews } from '../state/views.jsx';
import { useChats } from '../state/chats.jsx';
import { useNow } from '../state/useEmitter.js';
import { useI18n, useT } from '../i18n/index.jsx';
import { EmptyState, Section } from '../components/common.jsx';
import { UserAvatar } from '../components/UserAvatar.jsx';
import { DisplayName, ShortId } from '../components/people.jsx';

export function MessagesPage() {
  const t = useT();
  const { open, requests, scanning } = useChats();

  return (
    <Stack spacing={1.5}>
      <Section className="messages-intro">
        <Typography variant="body2" color="text.secondary">
          {t('messages.intro')}
        </Typography>
      </Section>
      {requests.length > 0 && (
        <Box className="requests">
          <Typography variant="h2" component="h2" sx={{ mb: 0.75, px: 0.5 }}>
            {t('messages.requests', { count: requests.length })}
          </Typography>
          <ConversationList conversations={requests} />
        </Box>
      )}
      {open.length > 0 ? (
        <ConversationList conversations={open} />
      ) : (
        requests.length === 0 && <EmptyState>{t(scanning ? 'messages.reading' : 'messages.empty')}</EmptyState>
      )}
    </Stack>
  );
}

function ConversationList({ conversations }) {
  return (
    <Card className="card conversations">
      <CardContent sx={{ py: 0, px: 0 }}>
        {conversations.map((conversation, i) => (
          <Fragment key={conversation.partner}>
            {i > 0 && <Divider />}
            <ConversationRow conversation={conversation} />
          </Fragment>
        ))}
      </CardContent>
    </Card>
  );
}

function ConversationRow({ conversation }) {
  const { t, fmt } = useI18n();
  const views = useViews();
  const now = useNow();
  const { partner, last, unread } = conversation;
  const name = views.nameOf(partner);

  return (
    <ListItemButton component={RouterLink} to={`/messages/${partner}`} className="conversation" data-partner={partner} sx={{ py: 1.5, px: 2 }}>
      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', width: '100%', minWidth: 0 }}>
        <Badge color="primary" badgeContent={unread} max={99} overlap="circular">
          <UserAvatar id={partner} name={name} />
        </Badge>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Stack direction="row" spacing={0.75} useFlexGap sx={{ alignItems: 'baseline', flexWrap: 'wrap' }}>
            <Typography component="span" sx={{ fontWeight: unread ? 750 : 650 }}>
              <DisplayName name={name} />
            </Typography>
            <ShortId id={partner} />
            {last && (
              <Typography component="span" variant="body2" color="text.secondary" sx={{ ml: 'auto' }} title={fmt.dateTime(last.ts)}>
                {fmt.timeAgo(Math.min(last.ts, last.receivedAt), now)}
              </Typography>
            )}
          </Stack>
          <Typography
            variant="body2"
            color={unread ? 'text.primary' : 'text.secondary'}
            className="preview"
            sx={{ mt: 0.25, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {last ? <Preview message={last} /> : t('messages.nothingYet')}
          </Typography>
        </Box>
      </Stack>
    </ListItemButton>
  );
}

/** The last line of a conversation, one line only: who wrote it, and what of. */
function Preview({ message }) {
  const t = useT();
  const text = message.text ?? t('messages.imageCount', { count: message.images.length });
  const line = message.outgoing ? t('messages.youSaid', { text }) : text;
  return (
    <>
      {!message.text && <ImageOutlinedIcon fontSize="inherit" sx={{ verticalAlign: '-0.15em', mr: 0.5 }} />}
      {line}
    </>
  );
}
