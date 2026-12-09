// Top of the React tree: language, theme and baseline styles around either the
// app or a startup failure.
//
// The order matters. The language comes first, because the theme and the style
// cache both depend on the writing direction it chooses, and because the
// startup-failure page has to be translated too.

import { StrictMode } from 'react';
import { CacheProvider } from '@emotion/react';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { I18nProvider, useI18n } from './i18n/index.jsx';
import { themeFor } from './theme.js';
import { styleCacheFor } from './styles.js';
import { App } from './App.jsx';
import { Fatal } from './components/Fatal.jsx';

export function Root({ services, error, i18n }) {
  return (
    <StrictMode>
      <I18nProvider language={i18n.language} messages={i18n.messages}>
        <Styled>{error ? <Fatal error={error} /> : <App services={services} />}</Styled>
      </I18nProvider>
    </StrictMode>
  );
}

/** Theme and styles for the current writing direction. */
function Styled({ children }) {
  const { direction } = useI18n();
  return (
    <CacheProvider value={styleCacheFor(direction)}>
      <ThemeProvider theme={themeFor(direction)} defaultMode="system" disableTransitionOnChange>
        <CssBaseline enableColorScheme />
        {children}
      </ThemeProvider>
    </CacheProvider>
  );
}
