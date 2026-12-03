// #/people: follow by id, and everyone this device knows of.

import { Fragment, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Divider from '@mui/material/Divider';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { isAuthorId } from '../../core/feed.js';
import { useMe } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { usePublish } from '../state/actions.js';
import { useToast } from '../state/toast.jsx';
import { useNetworkState } from '../state/network.js';
import { plural } from '../lib/format.js';
import { EmptyState } from '../components/common.jsx';
import { UserAvatar } from '../components/UserAvatar.jsx';
import { AuthorLink, FollowButton, ShortId } from '../components/people.jsx';

export function PeoplePage() {
  return (
    <Stack spacing={1.5}>
      <FollowByIdForm />
      <PeopleList />
    </Stack>
  );
}

function FollowByIdForm() {
  const me = useMe();
  const publish = usePublish();
  const toast = useToast();
  const { searching } = useNetworkState();
  const [value, setValue] = useState('');

  const submit = async (event) => {
    event.preventDefault();
    const id = value.trim();
    if (!isAuthorId(id)) return toast('That is not a valid ID: IDs are 43 characters long.', 'error');
    if (id === me) return toast("That's your own ID.", 'error');
    if (await publish('follow', { target: id, following: true })) {
      setValue('');
      toast(searching ? 'Followed. Looking for people who have their posts…' : 'Followed. Their posts appear once a connected peer has them.', 'success');
    }
  };

  return (
    <Card component="form" className="card follow-form" onSubmit={submit}>
      <CardContent>
        <Typography variant="h2" component="h2" sx={{ mb: 1.5 }}>
          Follow by ID
        </Typography>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <TextField
            name="id"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            placeholder="Paste someone's ID"
            size="small"
            fullWidth
            autoComplete="off"
            slotProps={{ htmlInput: { 'aria-label': 'ID to follow', spellCheck: false } }}
          />
          <Button type="submit" variant="contained">
            Follow
          </Button>
        </Stack>
      </CardContent>
    </Card>
  );
}

function PeopleList() {
  const me = useMe();
  const views = useViews();
  const people = [...views.knownAuthors()].filter((a) => a !== me);
  if (!people.length) {
    return <EmptyState>Nobody here yet. Connect to peers from the Network section, or follow someone by ID.</EmptyState>;
  }
  // People you follow first, then named people by name, then the rest by id.
  const key = (a) => [views.isFollowing(a) ? 0 : 1, views.nameOf(a) ? 0 : 1, (views.nameOf(a) ?? '').toLocaleLowerCase(), a];
  people.sort((a, b) => {
    const [ka, kb] = [key(a), key(b)];
    for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return ka[i] < kb[i] ? -1 : 1;
    return 0;
  });
  return (
    <Card className="card people">
      <CardContent sx={{ py: 0.5 }}>
        {people.map((author, i) => (
          <Fragment key={author}>
            {i > 0 && <Divider />}
            <PersonRow author={author} />
          </Fragment>
        ))}
      </CardContent>
    </Card>
  );
}

function PersonRow({ author }) {
  const views = useViews();
  const name = views.nameOf(author);
  const bio = views.profiles.get(author)?.bio;
  return (
    <Stack direction="row" spacing={1.5} className="person-row" sx={{ alignItems: 'flex-start', py: 1.5 }}>
      <UserAvatar id={author} name={name} />
      <Box className="person-main" sx={{ flex: 1, minWidth: 0 }}>
        <Stack direction="row" spacing={0.75} useFlexGap className="person-name" sx={{ alignItems: 'baseline', flexWrap: 'wrap' }}>
          <AuthorLink id={author} name={name} />
          <ShortId id={author} />
        </Stack>
        {bio && (
          <Typography className="bio" sx={{ mt: 0.25, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {bio}
          </Typography>
        )}
        <Typography variant="body2" color="text.secondary" className="meta" sx={{ mt: 0.25 }}>
          {plural(views.postCountOf(author), 'post')} · {plural(views.followersOf(author).size, 'follower')}
        </Typography>
      </Box>
      <FollowButton author={author} />
    </Stack>
  );
}
