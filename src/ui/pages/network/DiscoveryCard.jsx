// Switches for the ways of finding peers. Choices are saved with the profile.

import { Fragment } from 'react';
import Box from '@mui/material/Box';
import Divider from '@mui/material/Divider';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import { useServices } from '../../state/services.jsx';
import { useNetworkState } from '../../state/network.js';
import { Section } from '../../components/common.jsx';

export function DiscoveryCard() {
  const { network, rooms, settings, saveSettings } = useServices();
  const { internetEnabled, localEnabled, roomsEnabled } = useNetworkState();

  const toggles = [
    {
      key: 'internet',
      title: 'Internet',
      description: 'Find peers through public WebTorrent trackers. Trackers see your IP address and that you use this app, never your posts.',
      on: internetEnabled,
      apply: (on) => (on ? network.enableInternet() : network.disableInternet()),
    },
    {
      key: 'rooms',
      title: 'Author rooms',
      description:
        'Find the people you follow: join a tracker room for each of them (and for yourself), where everyone who has their posts meets. Trackers learn whose posts your IP address is interested in.',
      on: roomsEnabled,
      apply: (on) => rooms?.setEnabled(on),
    },
    {
      key: 'local',
      title: 'Tabs in this browser',
      description: 'Connect to other tabs of this browser. Open the app with ?profile=<name> to give a tab its own identity.',
      on: localEnabled,
      apply: (on) => (on ? network.enableLocal() : network.disableLocal()),
    },
  ];

  const change = async (toggle, on) => {
    settings[toggle.key] = on;
    toggle.apply(on);
    await saveSettings(settings);
  };

  return (
    <Section title="Discovery">
      {toggles.map((toggle, i) => (
        <Fragment key={toggle.key}>
          {i > 0 && <Divider />}
          <Box component="label" className="toggle" sx={{ display: 'flex', gap: 1.5, alignItems: 'flex-start', py: 1, cursor: 'pointer' }}>
            <Switch name={toggle.key} checked={toggle.on} onChange={(event) => change(toggle, event.target.checked)} sx={{ mt: -0.5 }} />
            <Box>
              <Typography sx={{ fontWeight: 650 }}>{toggle.title}</Typography>
              <Typography variant="body2" color="text.secondary">
                {toggle.description}
              </Typography>
            </Box>
          </Box>
        </Fragment>
      ))}
    </Section>
  );
}
