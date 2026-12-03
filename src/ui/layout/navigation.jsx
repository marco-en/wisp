// The sections in the navigation (side list on wide screens, bottom bar on phones).
// Add an entry here and a matching <Route> in App.jsx to add a section.

import HomeOutlinedIcon from '@mui/icons-material/HomeOutlined';
import PublicOutlinedIcon from '@mui/icons-material/PublicOutlined';
import PeopleOutlineIcon from '@mui/icons-material/PeopleOutlined';
import HubOutlinedIcon from '@mui/icons-material/HubOutlined';
import PersonOutlineIcon from '@mui/icons-material/PersonOutlined';

export const NAV_ITEMS = [
  { id: 'home', label: 'Home', icon: <HomeOutlinedIcon /> },
  { id: 'everyone', label: 'Everyone', icon: <PublicOutlinedIcon /> },
  { id: 'people', label: 'People', icon: <PeopleOutlineIcon /> },
  { id: 'network', label: 'Network', icon: <HubOutlinedIcon /> },
  { id: 'me', label: 'Profile', icon: <PersonOutlineIcon /> },
];

/** The nav item a path belongs to (your own /u/<id> counts as Profile), or null. */
export function activeSection(pathname, me) {
  const [section, arg] = pathname.replace(/^\//, '').split('/');
  if (section === 'u') return arg === me ? 'me' : null;
  return NAV_ITEMS.some((item) => item.id === section) ? section : null;
}
