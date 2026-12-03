// #/everyone: every post that has reached this device.

import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useViews } from '../state/views.jsx';
import { PostList } from '../components/posts.jsx';

export function EveryonePage() {
  const views = useViews();
  return (
    <Stack spacing={1.5}>
      <Typography className="intro" color="text.secondary" sx={{ px: 0.5 }}>
        Every post that has reached this device, newest first.
      </Typography>
      <PostList entries={views.posts} emptyText="No posts yet. Connect to peers from the Network section, or write the first one." />
    </Stack>
  );
}
