// Background image downloads, and how much image data this device holds.

import { useState } from 'react';
import FormControlLabel from '@mui/material/FormControlLabel';
import Radio from '@mui/material/Radio';
import RadioGroup from '@mui/material/RadioGroup';
import Typography from '@mui/material/Typography';
import { useServices } from '../../state/services.jsx';
import { useEmitterVersion } from '../../state/useEmitter.js';
import { Section } from '../../components/common.jsx';
import { DEFAULT_CACHE_BYTES } from '../../../core/blobs.js';

const OPTIONS = [
  { value: 'always', label: 'Always' },
  { value: 'unmetered', label: 'Not on mobile data' },
  { value: 'never', label: 'Never' },
];

const megabytes = (bytes) => `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;

export function ImagesCard() {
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
    <Section title="Images" className="images-settings">
      <Typography sx={{ fontWeight: 650 }} id="image-prefetch-label">
        Download images of people you follow in the background
      </Typography>
      <Typography variant="body2" color="text.secondary">
        Keeps their images on this device, so they show at once and you can pass them on while they are offline. Images on screen always load.
        Browsers other than Chrome and Edge don’t say when you are on mobile data.
      </Typography>
      <RadioGroup aria-labelledby="image-prefetch-label" name="imagePrefetch" value={mode} onChange={change} sx={{ my: 0.5 }}>
        {OPTIONS.map((option) => (
          <FormControlLabel key={option.value} value={option.value} control={<Radio size="small" />} label={option.label} />
        ))}
      </RadioGroup>
      <Typography variant="body2" color="text.secondary" className="image-usage">
        Stored here: {megabytes(total)}, of which {megabytes(cached)} are images of people you don’t follow (kept up to{' '}
        {megabytes(DEFAULT_CACHE_BYTES)}).
      </Typography>
    </Section>
  );
}
