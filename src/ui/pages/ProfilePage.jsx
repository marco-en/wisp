// #/me: edit your profile, your ID, devices, backups, and your posts.

import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useServices } from '../state/services.jsx';
import { useViews } from '../state/views.jsx';
import { useT } from '../i18n/index.jsx';
import { IdLine, Section } from '../components/common.jsx';
import { ProfileForm } from '../components/ProfileForm.jsx';
import { BackupSection } from '../components/Backup.jsx';
import { DevicesSection } from '../components/Devices.jsx';
import { FeedList } from '../components/posts.jsx';

export function ProfilePage() {
  const t = useT();
  const { identity, profileName } = useServices();
  const views = useViews();
  return (
    <Stack spacing={1.5}>
      <ProfileForm />
      <Section title={t('profile.yourId')}>
        <Typography>{t('profile.idIsPublicKey')}</Typography>
        <IdLine id={identity.id} />
        <Typography color="text.secondary" variant="body2">
          {t(identity.isRoot ? 'profile.keysHere' : 'profile.deviceKeyHere', { profile: profileName })}
        </Typography>
      </Section>
      <DevicesSection />
      <BackupSection />
      <Typography variant="h2" component="h2" className="section-title" sx={{ pt: 1.5, px: 0.5 }}>
        {t('profile.yourPosts')}
      </Typography>
      <FeedList items={views.personFeed(identity.id)} emptyText={t('profile.nothingPosted')} />
    </Stack>
  );
}
