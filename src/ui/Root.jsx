// Top of the React tree: theme and baseline styles around either the app or a
// startup failure.

import { StrictMode } from 'react';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { theme } from './theme.js';
import { App } from './App.jsx';
import { Fatal } from './components/Fatal.jsx';

export function Root({ services, error }) {
  return (
    <StrictMode>
      <ThemeProvider theme={theme} defaultMode="system" disableTransitionOnChange>
        <CssBaseline enableColorScheme />
        {error ? <Fatal title={error.title} paragraphs={error.paragraphs} /> : <App services={services} />}
      </ThemeProvider>
    </StrictMode>
  );
}
