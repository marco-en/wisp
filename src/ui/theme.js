// The Material UI theme. Light and dark schemes are exposed as CSS variables;
// the mode follows the system unless the person picks one (ColorModeToggle).
// Restyle the whole app from here rather than with per-component colours.
//
// There is a theme per writing direction: Material UI reads `direction` for the
// few components that position themselves in script order (menus, tabs,
// drawers). Mirroring the rest of the styles is the style cache's job
// (styles.js).

import { createTheme } from '@mui/material/styles';

export const fontFamily = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
export const monoFamily = "ui-monospace, 'SF Mono', Menlo, Consolas, monospace";

const options = {
  cssVariables: { colorSchemeSelector: 'class' },
  colorSchemes: {
    light: {
      palette: {
        primary: { main: '#4f46e5' },
        success: { main: '#16a34a' },
        warning: { main: '#d97706' },
        error: { main: '#dc2626' },
        like: { main: '#e11d48', contrastText: '#ffffff' },
        rewisp: { main: '#16a34a', contrastText: '#ffffff' },
        background: { default: '#f6f7f9', paper: '#ffffff' },
        text: { primary: '#16181d', secondary: '#5f6672' },
        divider: '#e2e5ea',
      },
    },
    dark: {
      palette: {
        primary: { main: '#818cf8' },
        like: { main: '#fb7185', contrastText: '#0f1115' },
        rewisp: { main: '#4ade80', contrastText: '#0f1115' },
        background: { default: '#0f1115', paper: '#171a20' },
        text: { primary: '#e8eaed', secondary: '#9aa1ad' },
        divider: '#2a2f38',
      },
    },
  },
  shape: { borderRadius: 12 },
  typography: {
    fontFamily,
    h1: { fontSize: '1.35rem', fontWeight: 700, lineHeight: 1.25 },
    h2: { fontSize: '1.05rem', fontWeight: 700, lineHeight: 1.25 },
    button: { textTransform: 'none', fontWeight: 600 },
  },
  components: {
    MuiButton: {
      defaultProps: { disableElevation: true },
      styleOverrides: { root: { borderRadius: 999, whiteSpace: 'nowrap' } },
    },
    MuiCard: {
      defaultProps: { variant: 'outlined' },
    },
    MuiCardContent: {
      styleOverrides: { root: { '&:last-child': { paddingBottom: 16 } } },
    },
    MuiChip: {
      styleOverrides: { root: { fontWeight: 600 } },
    },
  },
};

const themes = { ltr: createTheme(options), rtl: createTheme({ ...options, direction: 'rtl' }) };

/** The theme for a writing direction ('ltr' or 'rtl'). */
export const themeFor = (direction) => themes[direction] ?? themes.ltr;

/** The left-to-right theme, for code that has no direction to hand. */
export const theme = themes.ltr;
