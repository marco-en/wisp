// #/u/<id>: someone's profile, their posts and what they passed on. While it
// is open, their author room is joined so the page can fill in from anyone who
// has their posts. Their replies are behind the second tab: on their own they
// read as half a conversation.

import { useEffect, useState } from 'react';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Stack from '@mui/material/Stack';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import Typography from '@mui/material/Typography';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { useNetworkState } from '../state/network.js';
import { plural } from '../lib/format.js';
import { IdLine, StatusDot } from '../components/common.jsx';
import { UserAvatar } from '../components/UserAvatar.jsx';
import { DisplayName, FollowButton } from '../components/people.jsx';
import { FeedList, PostList } from '../components/posts.jsx';
import { repliesLabel } from '../components/thread.jsx';

export function PersonPage({ author }) {
  const { store, rooms } = useServices();
  const views = useViews();
  const [tab, setTab] = useState('posts');
  const name = views.nameOf(author);
  const bio = views.profiles.get(author)?.bio;
  const feed = views.personFeed(author);
  const replies = views.repliesBy(author);

  useEffect(() => {
    rooms?.view(author);
    return () => rooms?.view(null);
  }, [rooms, author]);

  return (
    <Stack spacing={1.5}>
      <Card className="card person">
        <CardContent>
          <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }} className="person-top">
            <UserAvatar id={author} name={name} size="large" />
            <Box className="person-title" sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="h1" sx={{ mb: 0.25 }}>
                <DisplayName name={name} />
              </Typography>
              <IdLine id={author} />
            </Box>
            <FollowButton author={author} />
          </Stack>
          {bio && (
            <Typography className="bio" sx={{ mt: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {bio}
            </Typography>
          )}
          <Typography variant="body2" color="text.secondary" className="meta" sx={{ mt: 1 }}>
            {plural(views.postCountOf(author), 'post')}
            {views.replyCountBy(author) > 0 && ` · ${repliesLabel(views.replyCountBy(author))}`} ·{' '}
            {plural(views.followersOf(author).size, 'follower')} · {views.followingOf(author).size} following
          </Typography>
          {!store.latest(author) && <NotReachedYet author={author} />}
        </CardContent>
      </Card>
      <Tabs value={tab} onChange={(_event, next) => setTab(next)} className="person-tabs" sx={{ minHeight: 0 }}>
        <Tab value="posts" label="Posts" className="tab-posts" />
        <Tab value="replies" label="Replies" className="tab-replies" />
      </Tabs>
      {tab === 'posts' ? (
        <FeedList items={feed} emptyText="No posts yet." />
      ) : (
        <PostList entries={replies} emptyText="No replies yet." />
      )}
    </Stack>
  );
}

function NotReachedYet({ author }) {
  const { searching, inRoom, rooms } = useNetworkState();
  if (!searching || !inRoom(author)) {
    return (
      <Typography color="text.secondary" sx={{ mt: 1.5 }}>
        Nothing from this person has reached this device yet.
      </Typography>
    );
  }
  const others = rooms.find((r) => r.author === author)?.others;
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mt: 1.5 }}>
      <StatusDot state="connecting" />
      <Typography color="text.secondary" className="muted searching">
        {Number.isFinite(others) && others > 0
          ? `Looking for their posts: ${plural(others, 'peer')} in their room, connecting…`
          : 'Looking for their posts. Nobody who has them is online right now; this page fills in as soon as someone is.'}
      </Typography>
    </Stack>
  );
}
