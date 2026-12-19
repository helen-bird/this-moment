import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const asset = (name, enc) => readFile(new URL('public/' + name, root), enc);
const output = new URL('dist-local/', root);

// Only the browser entry and the explicitly listed UI assets belong in the
// static site. No Worker, environment files, server routes or user data.
const { outputFiles } = await build({
  absWorkingDir: fileURLToPath(root), entryPoints: ['src/local-entry.js'],
  bundle: true, platform: 'browser', format: 'iife', target: 'es2022', write: false, minify: true
});
export const files = new Map([['local-entry.js', outputFiles[0].contents]]);
for (const name of ['styles.css', 'calendar.js', 'i18n.js', 'app.js', 'icon.svg', 'icon-192.png', 'icon-512.png'])
  files.set(name, await asset(name));

for (const name of ['manifest.webmanifest', 'manifest.en.webmanifest']) {
  const manifest = JSON.parse(await asset(name, 'utf8'));
  // Let each installation's start URL supply its ID, including the subpath.
  delete manifest.id;
  manifest.scope = manifest.start_url = './';
  for (const icon of manifest.icons) icon.src = '.' + icon.src;
  files.set(name, JSON.stringify(manifest, null, 2) + '\n');
}

// Also apply the document policy on static hosts that ignore _headers. The
// worker itself still needs same-origin requests to precache the UI.
const headers = (await asset('_headers', 'utf8')).replace("form-action 'self'", "form-action 'none'");
const policy = headers.match(/Content-Security-Policy: (.+)/)[1]
  .replace("; frame-ancestors 'none'", '').replace("connect-src 'self'", "connect-src 'none'");
const html = (await asset('index.html', 'utf8'))
  .replace('<html ', '<html data-local="true" ')
  .replace('<meta charset="utf-8">', '<meta charset="utf-8">\n    <meta http-equiv="Content-Security-Policy" content="' + policy + '">')
  .replace('action="/api/login"', 'action="#"')
  .replace(/(src|href)="\//g, '$1="./')
  .replace('<script src="./app.js', '<script src="./local-entry.js" defer></script>\n    <script src="./app.js');
if (!html.includes('src="./local-entry.js"')) throw new Error('Missing local entry in the app shell.');
files.set('index.html', html);

const worker = await readFile(new URL('scripts/local-sw.js', root), 'utf8');
const hash = createHash('sha256').update(worker).update(headers);
for (const [path, contents] of files) hash.update(path).update(contents);
const revision = hash.digest('hex').slice(0, 20);
files.set('index.html', html.replace('data-local="true"', `data-local="true" data-local-revision="${revision}"`));
// Pin each response to this release, including during partial cache repairs.
const assets = {};
for (const [name, contents] of files)
  assets[name === 'index.html' ? './' : name] = 'sha256-' + createHash('sha256').update(contents).digest('base64');
files.set('sw.js', `const VERSION = "${revision}";\nconst ASSETS = ${JSON.stringify(assets)};\n` + worker);
files.set('_headers', headers);

await mkdir(output, { recursive: true });
for (const file of await readdir(output, { withFileTypes: true })) {
  if (!file.isFile() || !files.has(file.name))
    throw new Error('Unexpected entry in dist-local/. Move it out before building the static site.');
}
for (const [name, contents] of files) await writeFile(new URL(name, output), contents);
console.log('Static site ready in dist-local/ (' + revision + ')');
