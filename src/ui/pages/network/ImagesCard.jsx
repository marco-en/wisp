// Background image downloads, and how much image data this device holds.

import { useState } from 'react';
import FormControlLabel from '@mui/material/FormControlLabel';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import Typography from '@mui/material/Typography';
import { useServices } from '../../state/services.jsx';
import { useEmitterVersion } from '../../state/useEmitter.js';
import { useI18n } from '../../i18n/index.jsx';
import { Section } from '../../components/common.jsx';
import { DEFAULT_CACHE_BYTES } from '../../../core/blobs.js';

const OPTIONS = [
  { value: 'always', label: 'network.imagesAlways' },
  { value: 'unmetered', label: 'network.imagesUnmetered' },
  { value: 'never', label: 'network.imagesNever' },
];

export function ImagesCard() {
  const { t, fmt } = useI18n();
  const { media, blobs, settings, saveSettings } = useServices();
  const [mode, setMode] = useState(media.prefetch);
  useEmitterVersion(media, ['change']);
  const { total, cached } = blobs.usage();

  const change = async (event) => {
    const value = event.target.value;
    setMode(value);
    settings.imagePrefetch = value;
    media.setPrefetch(value);
    await saveSettings(settings);
  };

  return (
    <Section title={t('network.images')} className="images-settings">
      <Typography sx={{ fontWeight: 650 }} id="image-prefetch-label">
        {t('network.imagesTitle')}
      </Typography>
      <Typography variant="body2" color="text.secondary">
        {t('network.imagesDesc')}
      </Typography>
      <RadioGroup aria-labelledby="image-prefetch-label" name="imagePrefetch" value={mode} onChange={change} sx={{ my: 0.5 }}>
        {OPTIONS.map((option) => (
          <FormControlLabel key={option.value} value={option.value} control={<Radio size="small" />} label={t(option.label)} />
        ))}
      </RadioGroup>
      <Typography variant="body2" color="text.secondary" className="image-usage">
        {t('network.imagesUsage', {
          total: fmt.megabytes(total),
          cached: fmt.megabytes(cached),
          cap: fmt.megabytes(DEFAULT_CACHE_BYTES),
        })}
      </Typography>
    </Section>
  );
}
