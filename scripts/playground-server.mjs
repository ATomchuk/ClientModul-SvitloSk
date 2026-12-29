// Zero-dependency local HTTP server for testing @svitlosk/client + Service Worker at http://localhost:5173.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const HOST = '127.0.0.1';
const PORT = 5173;

const ROUTES = new Map([
  [
    '/',
    {
      file: join(rootDir, 'playground', 'index.html'),
      type: 'text/html; charset=utf-8',
      extra: { 'Cache-Control': 'no-cache' },
    },
  ],
  [
    '/index.html',
    {
      file: join(rootDir, 'playground', 'index.html'),
      type: 'text/html; charset=utf-8',
      extra: { 'Cache-Control': 'no-cache' },
    },
  ],
  [
    '/sw.js',
    {
      file: join(rootDir, 'playground', 'sw.js'),
      type: 'application/javascript; charset=utf-8',
      extra: { 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' },
    },
  ],
  [
    '/dist/index.js',
    {
      file: join(rootDir, 'dist', 'index.js'),
      type: 'application/javascript; charset=utf-8',
      extra: { 'Cache-Control': 'no-cache' },
    },
  ],
  [
    '/dist/index.js.map',
    {
      file: join(rootDir, 'dist', 'index.js.map'),
      type: 'application/json; charset=utf-8',
      extra: { 'Cache-Control': 'no-cache' },
    },
  ],
]);

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  const route = ROUTES.get(url.pathname);
  if (!route) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  try {
    const content = await readFile(route.file);
    res.writeHead(200, {
      'Content-Type': route.type,
      ...route.extra,
    });
    res.end(content);
  } catch {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Failed to read file. Run `npm run build` first if /dist/index.js is missing.');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`SvitloSk-2 playground listening at http://localhost:${PORT}`);
  console.log('Press Ctrl+C to stop.');
});
