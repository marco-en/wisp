// #/p/<author>/<id>: a post with its thread (DESIGN.md §4.3) — the chain above
// it as far as this device holds it, the post itself, and the replies that
// have reached this device. While the page is open, the log the post lives in
// is looked for, so arriving at a thread from a link fills it in.
//
// A thread is spread over the log of everyone who replied, and no client can
// know it holds all of them: the heading says "replies here", not a total.
//
// `?s=` is a seed (§4.4): the post itself, carried in the link. It is shown
// while the log is still on its way — and when the log never comes, which is
// what makes a shared link work with no peers at all. The stored entry always
// wins, so the page swaps to it the moment it arrives.

import { useEffect } from 'react';
import { useSearchParams } from 'react-router';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { replyOf } from '../../core/refs.js';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { useEntry, useSeedFromLink, useSeeds } from '../state/seeds.js';
import { useT } from '../i18n/index.jsx';
import { PostCard, PostList } from '../components/posts.jsx';
import { MissingPost, SeededNote } from '../components/thread.jsx';
import { Composer } from '../components/Composer.jsx';

const REPLY_PAGE_SIZE = 20;

export function ThreadPage({ author, id }) {
  const t = useT();
  const { rooms } = useServices();
  const views = useViews();
  const seeds = useSeeds();
  const [params] = useSearchParams();

  // The seed is read before anything is shown, so a link doesn't flash a
  // placeholder on its way to the post it carries.
  const settled = useSeedFromLink(params.get('s'), id, author);
  const entry = useEntry(id);
  const post = entry?.msg.type === 'post' ? entry : null;
  const held = views.entryOf(id) !== null;

  useEffect(() => {
    rooms?.view(views.personOf(author));
    return () => rooms?.view(null);
  }, [rooms, views, author]);

  // Opening a thread is the use that keeps a seed from being evicted.
  useEffect(() => {
    if (settled) seeds?.get(id);
  }, [seeds, id, settled]);

  if (!post) {
    return (
      <Card className="card post missing">
        <CardContent>{settled ? <MissingPost target={{ id, author }} /> : null}</CardContent>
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
      <PostCard entry={post} highlight seeded={!held} />
      {!held && <SeededNote />}
      <Card className="card">
        <CardContent>
          {/* Keyed on the post: moving to another thread starts its own draft, not this one's. */}
          <Composer key={post.id} replyTo={post} embedded />
        </CardContent>
      </Card>
      <Typography variant="h2" component="h2" className="section-title" sx={{ pt: 1, px: 0.5 }}>
        {replies.length ? t('thread.repliesHere', { count: replies.length }) : t('thread.repliesHeading')}
      </Typography>
      <PostList entries={replies} pageSize={REPLY_PAGE_SIZE} emptyText={t('thread.noReplies')} />
    </Stack>
  );
}
