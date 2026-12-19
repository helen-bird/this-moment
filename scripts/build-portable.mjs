import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { files } from './build-local.mjs';

// Build the double-click edition from the same allow-listed browser assets
// as the installable site. No server, bootstrap fetch or service worker.
const root = new URL('../', import.meta.url);
const output = new URL('download/This-Moment.html', root);
const license = await readFile(new URL('LICENSE', root), 'utf8');
const text = name => Buffer.from(files.get(name)).toString('utf8').replace(/\r\n?/g, '\n');
const hash = content => "'sha256-" + createHash('sha256').update(content).digest('base64') + "'";
const css = text('styles.css');
const scripts = [];
const icon = Buffer.from(files.get('icon.svg')).toString('base64');
let html = text('index.html')
  .replace('data-local="true"', 'data-local="true" data-portable="true"')
  .replace(/^[ \t]*<link rel="(?:manifest|apple-touch-icon)"[^>]*>/gm, '')
  .replace('href="./icon.svg"', 'href="data:image/svg+xml;base64,' + icon + '"')
  .replace(/<link rel="stylesheet"[^>]*>/, () => '<style>' + css + '</style>')
  .replace(/^[ \t]*<script src="\.\/([\w.-]+)(?:\?[^"]*)?" defer><\/script>/gm, (_, name) => {
    scripts.push(text(name));
    return '';
  });
if (scripts.length !== 4 || scripts.some(s => /<\/script/i.test(s)) || /<\/style/i.test(css)
    || /(?:href|src)="\.\//.test(html) || !html.includes('data-portable="true"'))
  throw new Error('The portable app must contain only self-contained browser assets.');

// Restrict inline execution to the exact code shipped with the app. Keep
// the scripts in their original order and run them after the DOM exists.
const policy = [
  "default-src 'none'", 'script-src ' + scripts.map(hash).join(' '), 'style-src ' + hash(css),
  'img-src data:', "connect-src 'none'", "base-uri 'none'", "form-action 'none'"
].join('; ');
html = html.replace(/(<meta http-equiv="Content-Security-Policy" content=")[^"]*"/, (_, prefix) => prefix + policy + '"')
  .replace('</body>', () => scripts.map(s => '<script>' + s + '</script>').join('\n') + '\n</body>')
  .replace('</head>', () => '<!-- Generated with npm run build:portable.\n' + license + '-->\n</head>');
if (!html.includes(policy)) throw new Error('Missing portable app content policy.');
if (process.argv.includes('--check')) {
  if (html !== await readFile(output, 'utf8')) throw new Error('Rebuild the download with npm run build:portable.');
  console.log('Single-file download matches the local app.');
} else {
  await mkdir(new URL('download/', root), { recursive: true });
  await writeFile(output, html);
  console.log('Single-file download ready in download/This-Moment.html');
}
