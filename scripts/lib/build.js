// Build the app into dist/ (vite.config.js) before driving it in a browser.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Builds the app; it is then served by scripts/serve.js at /dist/. */
export async function buildApp() {
  await build({ root: ROOT, logLevel: 'warn' });
  return '/dist';
}
