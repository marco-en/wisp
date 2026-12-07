// Live status: trackers, author rooms, peers, and what this device stores.

import Chip from '@mui/material/Chip';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import Typography from '@mui/material/Typography';
import { AUTHOR_TOPIC_PREFIX } from '../../../net/network.js';
import { shortId } from '../../../core/views.js';
import { useMe, useServices } from '../../state/services.jsx';
import { useViews } from '../../state/views.jsx';
import { useNetworkState } from '../../state/network.js';
import { useEmitterVersion, useNow } from '../../state/useEmitter.js';
import { hostOf, plural, timeAgo } from '../../lib/format.js';
import { Section, StatusDot } from '../../components/common.jsx';
import { UserAvatar } from '../../components/UserAvatar.jsx';
import { AuthorLink, ShortId } from '../../components/people.jsx';
import { monoFamily } from '../../theme.js';

const SOURCE_LABELS = { internet: 'internet', local: 'this browser', manual: 'invite' };
const ROOM_REASONS = {
  own: 'your room',
  viewing: 'viewing',
  follow: 'following',
  ref: 'a post someone passed on',
  recent: 'viewed recently',
  leaving: 'leaving',
};
const TRACKER_STATES = { open: 'connected', connecting: 'connecting…' };

/** A list of status rows, separated by dividers; muted details go to the right. */
function StatusList({ className = '', children }) {
  return (
    <List disablePadding className={`status-list ${className}`.trim()}>
      {children}
    </List>
  );
}

function StatusRow({ children, ...props }) {
  return (
    <ListItem
      disableGutters
      divider
      sx={{ gap: 1.25, py: 0.75, flexWrap: 'wrap', '&:last-child': { borderBottom: 0 } }}
      {...props}
    >
      {children}
    </ListItem>
  );
}

function Detail({ children, className = '', push = false }) {
  return (
    <Typography component="span" variant="body2" color="text.secondary" className={`muted ${className}`.trim()} sx={push ? { ml: 'auto' } : undefined}>
      {children}
    </Typography>
  );
}

const Badge = ({ label }) => <Chip className="badge" label={label} size="small" color="primary" variant="outlined" />;

export function TrackersCard() {
  const { internetEnabled, trackers } = useNetworkState();
  return (
    <Section title="Trackers">
      {internetEnabled ? (
        <StatusList className="trackers">
          {trackers.map((t) => (
            <StatusRow key={t.url}>
              <StatusDot state={t.state} />
              <Typography component="span" sx={{ fontFamily: monoFamily, fontSize: '0.85em' }} className="mono">
                {hostOf(t.url)}
              </Typography>
              <Detail push>{TRACKER_STATES[t.state] ?? t.error ?? 'disconnected'}</Detail>
            </StatusRow>
          ))}
        </StatusList>
      ) : (
        <Typography color="text.secondary">Internet discovery is off.</Typography>
      )}
    </Section>
  );
}

export function RoomsCard() {
  const me = useMe();
  const views = useViews();
  const { rooms: roomsService } = useServices();
  const { rooms, roomsEnabled, internetEnabled, roomReason } = useNetworkState();
  if (!roomsService) return null;

  const sorted = [...rooms].sort((a, b) => (a.author === me ? 0 : 1) - (b.author === me ? 0 : 1));
  let content;
  if (!roomsEnabled) content = <Typography color="text.secondary">Author rooms are off.</Typography>;
  else if (!sorted.length) content = <Typography color="text.secondary">No rooms yet.</Typography>;
  else {
    content = (
      <StatusList className="rooms">
        {sorted.map((room) => {
          const reason = roomReason(room.author);
          return (
            <StatusRow key={room.author} data-author={room.author}>
              <StatusDot state={room.holders ? 'open' : internetEnabled ? 'connecting' : 'off'} />
              {room.author === me ? (
                <Typography component="span" className="author" sx={{ fontWeight: 650 }}>
                  You
                </Typography>
              ) : (
                <AuthorLink id={room.author} name={views.nameOf(room.author)} />
              )}
              <Badge label={ROOM_REASONS[reason] ?? reason ?? ''} />
              <Detail push className="room-count">
                {`${room.holders} connected` + (room.others === null ? '' : ` · ${Number.isFinite(room.others) ? room.others : '?'} in room`)}
              </Detail>
            </StatusRow>
          );
        })}
      </StatusList>
    );
  }
  return (
    <Section title={`Author rooms (${rooms.length})`}>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        Tracker rooms where the people who have someone’s posts meet. “Connected” counts peers you are linked to that have them.
      </Typography>
      {content}
    </Section>
  );
}

export function PeersCard() {
  const me = useMe();
  const views = useViews();
  const now = useNow();
  const { peers } = useNetworkState();
  return (
    <Section title={`Peers (${peers.length})`}>
      {peers.length ? (
        <StatusList>
          {peers.map((peer, i) => {
            const roomAuthor = peer.topic?.startsWith(AUTHOR_TOPIC_PREFIX) ? peer.topic.slice(AUTHOR_TOPIC_PREFIX.length) : null;
            return (
              // Index keys: the rows hold no state.
              <StatusRow key={i}>
                {peer.remote ? <UserAvatar id={peer.remote} name={views.nameOf(peer.remote)} size="small" /> : <StatusDot state="connecting" />}
                {peer.remote ? <AuthorLink id={peer.remote} name={views.nameOf(peer.remote)} /> : <Detail>Handshaking…</Detail>}
                {peer.remote && <ShortId id={peer.remote} />}
                <Badge label={SOURCE_LABELS[peer.source] ?? peer.source ?? 'unknown'} />
                {roomAuthor && (
                  <Detail push className="via">
                    {roomAuthor === me ? 'via your room' : `via ${views.nameOf(roomAuthor) ?? shortId(roomAuthor)}’s room`}
                  </Detail>
                )}
                <Detail push={!roomAuthor}>{timeAgo(peer.since, now)}</Detail>
              </StatusRow>
            );
          })}
        </StatusList>
      ) : (
        <Typography color="text.secondary">No peers connected yet.</Typography>
      )}
    </Section>
  );
}

export function DeviceCard() {
  const { store } = useServices();
  useEmitterVersion(store, ['message']);
  const authors = store.authors().length;
  return (
    <Section title="This device">
      <Typography>
        {plural(store.size, 'message')} from {authors} {authors === 1 ? 'person' : 'people'} stored in this browser.
      </Typography>
    </Section>
  );
}
