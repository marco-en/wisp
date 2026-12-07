// Posts: the card for one post, quote cards, placeholders for posts that
// haven't arrived, and paged lists. The composer is in Composer.jsx.
//
// Threads (DESIGN.md §4.3): a reply says who it answers, a quote rewisp
// carries another post, and a rewisp shows the original card under a line
// saying who passed it on. Release 1 shows all of it; the reply, rewisp and
// quote buttons come with release 2.

import { useState } from 'react';
import { Link as RouterLink } from 'react-router';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import ChatBubbleOutlineIcon from '@mui/icons-material/ChatBubbleOutlineOutlined';
import FavoriteIcon from '@mui/icons-material/Favorite';
import FavoriteBorderIcon from '@mui/icons-material/FavoriteBorder';
import RepeatIcon from '@mui/icons-material/Repeat';
import { shortId, sortTime } from '../../core/views.js';
import { quoteOf, replyOf } from '../../core/refs.js';
import { useMe } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { usePublish } from '../state/actions.js';
import { useNow } from '../state/useEmitter.js';
import { useNetworkState } from '../state/network.js';
import { useWantAuthor } from '../state/refs.jsx';
import { splitLinks, timeAgo } from '../lib/format.js';
import { EmptyState, StatusDot } from './common.jsx';
import { UserAvatar } from './UserAvatar.jsx';
import { PostImages } from './PostImages.jsx';
import { AuthorLink, FollowIfNot, ShortId } from './people.jsx';

const PAGE_SIZE = 50;

/** The page of a post: its thread. A ref's author names the log to look in. */
export const postPath = ({ id, author }) => `/p/${author}/${id}`;
/** The same for a post we hold: its log is the one that signed it. */
export const refOf = (entry) => ({ id: entry.id, author: entry.msg.author });

export const repliesLabel = (n) => `${n} ${n === 1 ? 'reply' : 'replies'}`;

export function PostCard({ entry, rewispedBy = [], highlight = false }) {
  const views = useViews();
  const now = useNow();
  const { ts, body } = entry.msg;
  const author = views.authorOf(entry); // the person, whichever device posted it
  const name = views.nameOf(author);
  const reply = replyOf(entry.msg);
  const quote = quoteOf(entry.msg);

  return (
    <Card
      component="article"
      className={`card post${highlight ? ' current' : ''}`}
      data-id={entry.id}
      sx={highlight ? { borderColor: 'primary.main' } : undefined}
    >
      <CardContent>
        <RewispLine persons={rewispedBy} />
        <Box sx={{ display: 'flex', gap: 1.5 }}>
          <Box component={RouterLink} to={`/u/${author}`} tabIndex={-1} sx={{ textDecoration: 'none', alignSelf: 'flex-start' }}>
            <UserAvatar id={author} name={name} />
          </Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Stack component="header" direction="row" spacing={0.75} useFlexGap className="post-head" sx={{ alignItems: 'baseline', flexWrap: 'wrap' }}>
              <AuthorLink id={author} name={name} />
              <ShortId id={author} />
              <Link
                component={RouterLink}
                to={postPath(refOf(entry))}
                className="time"
                variant="body2"
                color="text.secondary"
                underline="hover"
                title={new Date(ts).toLocaleString()}
              >
                · {timeAgo(sortTime(entry), now)}
              </Link>
            </Stack>
            {reply && <ReplyLine to={reply.parent} />}
            {body.text && (
              <Typography className="post-text" sx={{ mt: 0.25, mb: 0.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                <PostText text={body.text} />
              </Typography>
            )}
            {body.images && <PostImages images={body.images} sensitive={body.sensitive === true} />}
            {quote && <QuoteCard quote={quote} />}
            <PostActions entry={entry} author={author} />
          </Box>
        </Box>
      </CardContent>
    </Card>
  );
}

/** Reply, rewisp and like counts. Only the like is a button until release 2. */
function PostActions({ entry, author }) {
  const me = useMe();
  const views = useViews();
  const publish = usePublish();
  const likers = views.likesOf(entry.id);
  const liked = likers.has(me);
  const replies = views.replyCountOf(entry.id);
  const rewisps = views.rewispsOf(entry.id).size;
  const muted = { ml: -1, minWidth: 0, color: 'text.secondary' };

  return (
    <Stack component="footer" direction="row" spacing={1.5} className="post-actions" sx={{ alignItems: 'center' }}>
      <Button
        component={RouterLink}
        to={postPath(refOf(entry))}
        className="reply"
        aria-label={`${repliesLabel(replies)}, open the thread`}
        size="small"
        color="inherit"
        startIcon={<ChatBubbleOutlineIcon />}
        sx={{ ...muted, '&:hover': { color: 'primary.main' } }}
      >
        <span className="reply-count">{replies}</span>
      </Button>
      {rewisps > 0 && (
        <Stack direction="row" spacing={0.5} className="rewisp" sx={{ alignItems: 'center', color: 'text.secondary' }}>
          <RepeatIcon fontSize="small" />
          <Typography component="span" variant="body2" className="rewisp-count" aria-label={`${rewisps} rewisped this`}>
            {rewisps}
          </Typography>
        </Stack>
      )}
      <Button
        className={liked ? 'like on' : 'like'}
        aria-pressed={liked}
        aria-label={liked ? 'Unlike' : 'Like'}
        size="small"
        color="inherit"
        startIcon={liked ? <FavoriteIcon /> : <FavoriteBorderIcon />}
        onClick={() => publish('like', { target: entry.id, value: !liked })}
        sx={{ ...muted, ml: 0, color: liked ? 'like.main' : 'text.secondary', '&:hover': { color: 'like.main' } }}
      >
        <span className="like-count">{likers.size}</span>
      </Button>
      <FollowIfNot author={author} size="small" />
    </Stack>
  );
}

/** "Alice rewisped" above a post that is in the feed because someone passed it on. */
function RewispLine({ persons }) {
  const me = useMe();
  const views = useViews();
  if (!persons.length) return null;
  const name = (person) => (person === me ? 'You' : views.nameOf(person) ?? shortId(person));
  const label =
    persons.length === 1
      ? `${name(persons[0])} rewisped`
      : persons.length === 2
        ? `${name(persons[0])} and ${name(persons[1])} rewisped`
        : `${name(persons[0])} and ${persons.length - 1} others rewisped`;
  return (
    <Stack direction="row" spacing={0.75} className="rewisp-line" sx={{ alignItems: 'center', mb: 0.75, color: 'text.secondary' }}>
      <RepeatIcon fontSize="small" />
      <Typography variant="body2" color="text.secondary">
        {label}
      </Typography>
    </Stack>
  );
}

/** Who a reply answers. The ref names them, so the parent itself isn't needed. */
function ReplyLine({ to }) {
  const views = useViews();
  const name = views.nameOf(to.author);
  return (
    <Typography variant="body2" color="text.secondary" className="reply-line" sx={{ mt: 0.25 }}>
      Replying to{' '}
      <Link component={RouterLink} to={postPath(to)} color="inherit" underline="hover">
        {name ?? shortId(views.personOf(to.author))}
      </Link>
    </Typography>
  );
}

/** The post a quote rewisp carries, or a placeholder until it arrives. */
function QuoteCard({ quote }) {
  const views = useViews();
  const now = useNow();
  const post = views.entryOf(quote.id);
  const frame = {
    mt: 1,
    p: 1.25,
    border: 1,
    borderColor: 'divider',
    borderRadius: 2,
  };
  if (!post || post.msg.type !== 'post') {
    return (
      <Box className="quote missing" sx={frame}>
        <MissingPost target={quote} />
      </Box>
    );
  }
  const author = views.authorOf(post);
  const name = views.nameOf(author);
  const { body } = post.msg;
  return (
    <Box className="quote" sx={frame}>
      <Stack direction="row" spacing={0.75} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
        <UserAvatar id={author} name={name} size="small" />
        <AuthorLink id={author} name={name} />
        <ShortId id={author} />
        <Link
          component={RouterLink}
          to={postPath(quote)}
          className="time"
          variant="body2"
          color="text.secondary"
          underline="hover"
          title={new Date(post.msg.ts).toLocaleString()}
        >
          · {timeAgo(sortTime(post), now)}
        </Link>
      </Stack>
      {body.text && (
        <Typography
          className="post-text"
          sx={{
            mt: 0.5,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            display: '-webkit-box',
            WebkitLineClamp: 6,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {body.text}
        </Typography>
      )}
      {body.images && <PostImages images={body.images} sensitive={body.sensitive === true} />}
    </Box>
  );
}

/**
 * Stands in for a post this device doesn't hold, and asks for its log while it
 * is on screen (DESIGN.md §4.3). A reference to a message that was never
 * written looks exactly like one that hasn't arrived, so this never promises
 * the post exists.
 */
export function MissingPost({ target, children }) {
  const views = useViews();
  const { searching, inRoom } = useNetworkState();
  useWantAuthor(target.author);
  const looking = searching && inRoom(views.personOf(target.author));
  return (
    <Stack direction="row" spacing={1} className="missing-post" sx={{ alignItems: 'center' }}>
      {looking && <StatusDot state="connecting" />}
      <Typography variant="body2" color="text.secondary">
        {children ??
          (looking
            ? 'Looking for this post. It appears here as soon as someone who has it is online.'
            : 'This post hasn’t reached this device yet.')}
      </Typography>
    </Stack>
  );
}

/** Post text with its http(s) URLs made clickable; they open in a new tab. */
function PostText({ text }) {
  return splitLinks(text).map((part, i) =>
    part.href ? (
      <Link key={i} href={part.href} target="_blank" rel="noopener noreferrer nofollow ugc">
        {part.text}
      </Link>
    ) : (
      part.text
    ),
  );
}

/** Posts in the order given, `pageSize` at a time. */
export function PostList({ entries, emptyText, pageSize = PAGE_SIZE }) {
  const [limit, setLimit] = useState(pageSize);
  if (!entries.length) return <EmptyState>{emptyText}</EmptyState>;
  const shown = entries.slice(0, limit);
  return (
    <>
      <Stack spacing={1.5} className="posts">
        {shown.map((entry) => (
          <PostCard key={entry.id} entry={entry} />
        ))}
      </Stack>
      <MoreButton hidden={entries.length <= shown.length} onClick={() => setLimit((n) => n + pageSize)} />
    </>
  );
}

/**
 * Feed items from views.homeFeed() / views.personFeed(): posts, posts someone
 * passed on, and placeholders for those that haven't arrived.
 */
export function FeedList({ items, emptyText, pageSize = PAGE_SIZE }) {
  const [limit, setLimit] = useState(pageSize);
  if (!items.length) return <EmptyState>{emptyText}</EmptyState>;
  const shown = items.slice(0, limit);
  return (
    <>
      <Stack spacing={1.5} className="posts">
        {shown.map((item) =>
          item.post ? (
            <PostCard key={item.id} entry={item.post} rewispedBy={item.rewispedBy} />
          ) : (
            <Card key={item.id} component="article" className="card post missing" data-id={item.id}>
              <CardContent>
                <RewispLine persons={item.rewispedBy} />
                <MissingPost target={item.target} />
              </CardContent>
            </Card>
          ),
        )}
      </Stack>
      <MoreButton hidden={items.length <= shown.length} onClick={() => setLimit((n) => n + pageSize)} />
    </>
  );
}

function MoreButton({ hidden, onClick }) {
  if (hidden) return null;
  return (
    <Box sx={{ textAlign: 'center', mt: 1, mb: 3 }}>
      <Button className="more" variant="outlined" onClick={onClick}>
        Show more
      </Button>
    </Box>
  );
}
