import { createServer } from 'node:http';
import { extname } from 'node:path';
import { parseArgs } from 'node:util';
import { files } from './build-local.mjs';

const { values } = parseArgs({ options: {
  port: { type: 'string', default: '4173' }, base: { type: 'string', default: '/' }
} });
const port = Number(values.port);
const segments = values.base.split('/').filter(Boolean);
if (!Number.isInteger(port) || port < 0 || port > 65535 || segments.some(s => !/^[\w-][\w.-]*$/.test(s)))
  throw new Error('Usage: npm run dev:local -- --port 4173 --base /this-moment/');
const base = '/' + segments.map(s => s + '/').join('');
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml'
};
const headers = Object.fromEntries(files.get('_headers').trim().split('\n').slice(1)
  .map(line => line.trim().split(/: (.*)/)));

const server = createServer((req, res) => {
  if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
  const path = req.url.split('?')[0];
  if (path === base.slice(0, -1)) return res.writeHead(308, { Location: base }).end();
  const name = path.startsWith(base) && (path.slice(base.length) || 'index.html');
  if (!files.has(name) || name === '_headers') return res.writeHead(404).end();
  res.writeHead(200, { ...headers, 'Content-Type': types[extname(name)] });
  res.end(req.method === 'HEAD' ? undefined : files.get(name));
});
server.listen(port, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port + base));
