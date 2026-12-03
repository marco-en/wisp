// Vite builds the app (React + Material UI) into dist/.
//
//   npm start          dev server with hot reload on http://localhost:8080
//   npm run build      production build in dist/ (static files, any host)
//
// Only the UI needs the build: src/core and src/net are plain ES modules that
// Node tests and test/browser/ load directly.

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Scripts only from this origin, never inline; network access limited to
 * WebSocket trackers (plus local ones for development and tests). WebRTC
 * connections are not governed by CSP.
 *
 * Styles may be inline: Material UI (Emotion) injects <style> elements at run
 * time. A nonce would not help on static hosting, where it can't change per
 * request. User content still never becomes markup: React renders it as text.
 */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  // blob: object URLs of stored images; data: their inline placeholders.
  "img-src 'self' data: blob:",
  "connect-src 'self' wss: ws://localhost:* ws://127.0.0.1:*",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

/**
 * Add the CSP to the built page only: the dev server needs an inline script
 * (React Fast Refresh) that this policy would block.
 */
function contentSecurityPolicy() {
  return {
    name: 'content-security-policy',
    apply: 'build',
    transformIndexHtml: () => [
      { tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: CSP }, injectTo: 'head-prepend' },
    ],
  };
}

export default defineConfig({
  // Relative asset URLs: dist/ works from any path (the browser tests serve it at /dist/).
  base: './',
  plugins: [react(), contentSecurityPolicy()],
  // React + Material UI make one ~200 kB (gzip) bundle; split routes with lazy() once sections grow.
  build: { chunkSizeWarningLimit: 1000 },
  server: { port: 8080, strictPort: true },
  preview: { port: 8080, strictPort: true },
});
