// A person's avatar: the first character of their name on a colour derived from their id.

import Avatar from '@mui/material/Avatar';
import { hueOf, initialOf } from '../lib/format.js';

const SIZES = {
  small: { width: 28, height: 28, fontSize: '0.8rem' },
  medium: { width: 40, height: 40, fontSize: '1rem' },
  large: { width: 64, height: 64, fontSize: '1.6rem' },
};

export function UserAvatar({ id, name, size = 'medium', sx }) {
  const hue = hueOf(id);
  return (
    <Avatar
      aria-hidden="true"
      className="avatar"
      sx={[
        SIZES[size],
        { fontWeight: 700, bgcolor: `hsl(${hue} 65% 88%)`, color: `hsl(${hue} 55% 30%)` },
        (theme) => theme.applyStyles('dark', { bgcolor: `hsl(${hue} 40% 28%)`, color: `hsl(${hue} 80% 85%)` }),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {initialOf(name)}
    </Avatar>
  );
}
