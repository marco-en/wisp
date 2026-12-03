// Cycle the colour scheme: system → light → dark.

import { useColorScheme } from '@mui/material/styles';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import BrightnessAutoIcon from '@mui/icons-material/BrightnessAuto';
import LightModeIcon from '@mui/icons-material/LightModeOutlined';
import DarkModeIcon from '@mui/icons-material/DarkModeOutlined';

const MODES = {
  system: { next: 'light', label: 'Theme: system', icon: <BrightnessAutoIcon /> },
  light: { next: 'dark', label: 'Theme: light', icon: <LightModeIcon /> },
  dark: { next: 'system', label: 'Theme: dark', icon: <DarkModeIcon /> },
};

export function ColorModeToggle() {
  const { mode, setMode } = useColorScheme();
  const current = MODES[mode ?? 'system'];
  return (
    <Tooltip title={current.label}>
      <IconButton aria-label={current.label} onClick={() => setMode(current.next)} size="small">
        {current.icon}
      </IconButton>
    </Tooltip>
  );
}
