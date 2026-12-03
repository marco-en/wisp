// #/me: edit your profile, your ID, backups, and your posts.

import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { IdLine, Section } from '../components/common.jsx';
import { ProfileForm } from '../components/ProfileForm.jsx';
import { BackupSection } from '../components/Backup.jsx';
import { PostList } from '../components/posts.jsx';

export function ProfilePage() {
  const { identity, profileName } = useServices();
  const views = useViews();
  return (
    <Stack spacing={1.5}>
      <ProfileForm />
      <Section title="Your ID">
        <Typography>Your ID is your public key. Share it so people can follow you.</Typography>
        <IdLine id={identity.id} />
        <Typography color="text.secondary" variant="body2">
          Your keys exist only in this browser (profile slot “{profileName}”). Clearing this site’s data deletes your identity unless you
          have a backup.
        </Typography>
      </Section>
      <BackupSection />
      <Typography variant="h2" component="h2" className="section-title" sx={{ pt: 1.5, px: 0.5 }}>
        Your posts
      </Typography>
      <PostList entries={views.postsBy(identity.id)} emptyText="You haven't posted yet." />
    </Stack>
  );
}
