// Cycle the colour scheme: system → light → dark.

import { useColorScheme } from '@mui/material/styles';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import BrightnessAutoIcon from '@mui/icons-material/BrightnessAuto';
import LightModeIcon from '@mui/icons-material/LightModeOutlined';
import DarkModeIcon from '@mui/icons-material/DarkModeOutlined';
import { useT } from '../i18n/index.jsx';

const MODES = {
  system: { next: 'light', label: 'theme.system', icon: <BrightnessAutoIcon /> },
  light: { next: 'dark', label: 'theme.light', icon: <LightModeIcon /> },
  dark: { next: 'system', label: 'theme.dark', icon: <DarkModeIcon /> },
};

export function ColorModeToggle() {
  const t = useT();
  const { mode, setMode } = useColorScheme();
  const current = MODES[mode ?? 'system'];
  const label = t(current.label);
  return (
    <Tooltip title={label}>
      <IconButton aria-label={label} onClick={() => setMode(current.next)} size="small">
        {current.icon}
      </IconButton>
    </Tooltip>
  );
}
