// #/home: the composer (or onboarding before you have a profile) and your home feed.

import Stack from '@mui/material/Stack';
import { useMe } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { FeedList } from '../components/posts.jsx';
import { Composer } from '../components/Composer.jsx';
import { ProfileForm } from '../components/ProfileForm.jsx';

export function HomePage() {
  const me = useMe();
  const views = useViews();
  return (
    <Stack spacing={1.5}>
      {views.profiles.has(me) ? <Composer /> : <ProfileForm welcome />}
      <FeedList
        items={views.homeFeed()}
        emptyText="Your home feed shows your posts and the people you follow, and what they pass on. Find people under Everyone or People."
      />
    </Stack>
  );
}
