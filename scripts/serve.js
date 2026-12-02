// Zero-dependency static file server for local development.
// WebCrypto needs a secure context: http://localhost and http://127.0.0.1 qualify.
//
//   node scripts/serve.js [port]      (default 8080, or $PORT)

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function send(res, status, body = '', headers = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}

export function startServer({ port = 8080, host = '127.0.0.1', root = ROOT } = {}) {
  const server = http.createServer(async (req, res) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      return send(res, 400, 'bad request');
    }
    // Never serve dotfiles or dot-directories (.git, .env, ...).
    if (pathname.split('/').some((segment) => segment.startsWith('.'))) return send(res, 404, 'not found');

    let filePath = path.join(root, pathname);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) return send(res, 403, 'forbidden');

    let info = await stat(filePath).catch(() => null);
    if (info?.isDirectory()) {
      // Redirect /dir to /dir/ so relative URLs in its index.html resolve correctly.
      if (!pathname.endsWith('/')) return send(res, 301, '', { location: pathname + '/' });
      filePath = path.join(filePath, 'index.html');
      info = await stat(filePath).catch(() => null);
    }
    if (!info?.isFile()) return send(res, 404, 'not found');

    res.writeHead(200, {
      'content-type': CONTENT_TYPES[path.extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(await readFile(filePath));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? process.env.PORT ?? 8080);
  const server = await startServer({ port });
  console.log(`Serving ${ROOT} on http://localhost:${server.address().port}/`);
}
