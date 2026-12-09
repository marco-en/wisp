// Small building blocks for showing people: names, short ids, links, follow buttons.

import { Link as RouterLink } from 'react-router';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Link from '@mui/material/Link';
import { shortId } from '../../core/views.js';
import { useMe } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { usePublish } from '../state/actions.js';
import { useT } from '../i18n/index.jsx';
import { monoFamily } from '../theme.js';

/** The display name, or a muted "Unnamed" for people without a profile. */
export function DisplayName({ name }) {
  const t = useT();
  if (name) return name;
  return (
    <Box component="span" className="unnamed" sx={{ fontStyle: 'italic', color: 'text.secondary' }}>
      {t('common.unnamed')}
    </Box>
  );
}

/** Names are not unique, so a short id is always shown next to them. */
export function ShortId({ id }) {
  return (
    <Box component="span" className="id mono" title={id} sx={{ fontFamily: monoFamily, fontSize: '0.85em', color: 'text.secondary' }}>
      {shortId(id)}
    </Box>
  );
}

/** Link to someone's page, labelled with their name. */
export function AuthorLink({ id, name }) {
  return (
    <Link component={RouterLink} to={`/u/${id}`} className="author" color="inherit" underline="hover" sx={{ fontWeight: 650 }}>
      <DisplayName name={name} />
    </Link>
  );
}

export function FollowButton({ author, size = 'medium' }) {
  const t = useT();
  const views = useViews();
  const publish = usePublish();
  const on = views.isFollowing(author);
  return (
    <Button
      className={on ? 'follow on' : 'follow'}
      aria-pressed={on}
      size={size}
      variant={on ? 'outlined' : 'contained'}
      onClick={() => publish('follow', { target: author, following: !on })}
    >
      {t(on ? 'people.following' : 'people.follow')}
    </Button>
  );
}

/** Follow button for anyone but yourself and people you already follow. */
export function FollowIfNot({ author, size }) {
  const me = useMe();
  const views = useViews();
  if (author === me || views.isFollowing(author)) return null;
  return <FollowButton author={author} size={size} />;
}
