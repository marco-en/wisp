// #/p/<author>/<id>: a post with its thread (DESIGN.md §4.3) — the chain above
// it as far as this device holds it, the post itself, and the replies that
// have reached this device. While the page is open, the log the post lives in
// is looked for, so arriving at a thread from a link fills it in.
//
// A thread is spread over the log of everyone who replied, and no client can
// know it holds all of them: the heading says "replies here", not a total.

import { useEffect } from 'react';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { replyOf } from '../../core/refs.js';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { PostCard, PostList } from '../components/posts.jsx';
import { MissingPost, repliesLabel } from '../components/thread.jsx';
import { Composer } from '../components/Composer.jsx';

const REPLY_PAGE_SIZE = 20;

export function ThreadPage({ author, id }) {
  const { rooms } = useServices();
  const views = useViews();
  const entry = views.entryOf(id);
  const post = entry?.msg.type === 'post' ? entry : null;

  useEffect(() => {
    rooms?.view(views.personOf(author));
    return () => rooms?.view(null);
  }, [rooms, views, author]);

  if (!post) {
    return (
      <Card className="card post missing">
        <CardContent>
          <MissingPost target={{ id, author }} />
        </CardContent>
      </Card>
    );
  }

  const ancestors = views.ancestorsOf(post);
  const above = ancestors[0] ?? post;
  const gap = replyOf(above.msg); // the chain goes further up than we hold
  const replies = views.repliesTo(id);

  return (
    <Stack spacing={1.5}>
      {gap && (
        <Card className="card post missing">
          <CardContent>
            <MissingPost target={gap.parent} />
          </CardContent>
        </Card>
      )}
      {ancestors.length > 0 && <PostList entries={ancestors} />}
      {/* No rewisp line here: who passed it on belongs to a feed, and the count is in the card. */}
      <PostCard entry={post} highlight />
      <Card className="card">
        <CardContent>
          {/* Keyed on the post: moving to another thread starts its own draft, not this one's. */}
          <Composer key={post.id} replyTo={post} embedded />
        </CardContent>
      </Card>
      <Typography variant="h2" component="h2" className="section-title" sx={{ pt: 1, px: 0.5 }}>
        {replies.length ? `${repliesLabel(replies.length)} here` : 'Replies'}
      </Typography>
      <PostList
        entries={replies}
        pageSize={REPLY_PAGE_SIZE}
        emptyText="No replies have reached this device. Replies live in the log of whoever wrote them, so some may still be on their way."
      />
    </Stack>
  );
}
