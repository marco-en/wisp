// #/me: edit your profile, your ID, devices, backups, and your posts.

import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { IdLine, Section } from '../components/common.jsx';
import { ProfileForm } from '../components/ProfileForm.jsx';
import { BackupSection } from '../components/Backup.jsx';
import { DevicesSection } from '../components/Devices.jsx';
import { FeedList } from '../components/posts.jsx';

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
          {identity.isRoot
            ? `Your keys exist only in this browser (profile slot “${profileName}”). Clearing this site’s data deletes your identity unless you have a backup.`
            : `This browser holds a device key of its own (profile slot “${profileName}”), not your main key. Clearing this site’s data removes it from this browser; your identity stays on your main device.`}
        </Typography>
      </Section>
      <DevicesSection />
      <BackupSection />
      <Typography variant="h2" component="h2" className="section-title" sx={{ pt: 1.5, px: 0.5 }}>
        Your posts
      </Typography>
      <FeedList items={views.personFeed(identity.id)} emptyText="You haven't posted yet." />
    </Stack>
  );
}
