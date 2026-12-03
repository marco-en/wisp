// Posts: the card for one post and paged lists. The composer is in Composer.jsx.

import { useState } from 'react';
import { Link as RouterLink } from 'react-router';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import FavoriteIcon from '@mui/icons-material/Favorite';
import FavoriteBorderIcon from '@mui/icons-material/FavoriteBorder';
import { sortTime } from '../../core/views.js';
import { useMe } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { usePublish } from '../state/actions.js';
import { useNow } from '../state/useEmitter.js';
import { splitLinks, timeAgo } from '../lib/format.js';
import { EmptyState } from './common.jsx';
import { UserAvatar } from './UserAvatar.jsx';
import { PostImages } from './PostImages.jsx';
import { AuthorLink, FollowIfNot, ShortId } from './people.jsx';

const PAGE_SIZE = 50;

export function PostCard({ entry }) {
  const me = useMe();
  const views = useViews();
  const publish = usePublish();
  const now = useNow();
  const { ts, body } = entry.msg;
  const author = views.authorOf(entry); // the person, whichever device posted it
  const name = views.nameOf(author);
  const likers = views.likesOf(entry.id);
  const liked = likers.has(me);

  return (
    <Card component="article" className="card post" data-id={entry.id}>
      <CardContent sx={{ display: 'flex', gap: 1.5 }}>
        <Box component={RouterLink} to={`/u/${author}`} tabIndex={-1} sx={{ textDecoration: 'none', alignSelf: 'flex-start' }}>
          <UserAvatar id={author} name={name} />
        </Box>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Stack component="header" direction="row" spacing={0.75} useFlexGap className="post-head" sx={{ alignItems: 'baseline', flexWrap: 'wrap' }}>
            <AuthorLink id={author} name={name} />
            <ShortId id={author} />
            <Typography component="span" variant="body2" color="text.secondary" className="time" title={new Date(ts).toLocaleString()}>
              · {timeAgo(sortTime(entry), now)}
            </Typography>
          </Stack>
          {body.text && (
            <Typography className="post-text" sx={{ mt: 0.25, mb: 0.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              <PostText text={body.text} />
            </Typography>
          )}
          {body.images && <PostImages images={body.images} sensitive={body.sensitive === true} />}
          <Stack component="footer" direction="row" spacing={1.5} className="post-actions" sx={{ alignItems: 'center' }}>
            <Button
              className={liked ? 'like on' : 'like'}
              aria-pressed={liked}
              aria-label={liked ? 'Unlike' : 'Like'}
              size="small"
              color="inherit"
              startIcon={liked ? <FavoriteIcon /> : <FavoriteBorderIcon />}
              onClick={() => publish('like', { target: entry.id, value: !liked })}
              sx={{ ml: -1, minWidth: 0, color: liked ? 'like.main' : 'text.secondary', '&:hover': { color: 'like.main' } }}
            >
              <span className="like-count">{likers.size}</span>
            </Button>
            <FollowIfNot author={author} size="small" />
          </Stack>
        </Box>
      </CardContent>
    </Card>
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

/** Posts newest first, PAGE_SIZE at a time. */
export function PostList({ entries, emptyText }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  if (!entries.length) return <EmptyState>{emptyText}</EmptyState>;
  const shown = entries.slice(0, limit);
  return (
    <>
      <Stack spacing={1.5} className="posts">
        {shown.map((entry) => (
          <PostCard key={entry.id} entry={entry} />
        ))}
      </Stack>
      {entries.length > shown.length && (
        <Box sx={{ textAlign: 'center', mt: 1, mb: 3 }}>
          <Button className="more" variant="outlined" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
            Show more
          </Button>
        </Box>
      )}
    </>
  );
}
