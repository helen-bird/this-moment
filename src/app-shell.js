// Old service workers explicitly bypass /api/. These public, fixed static
// routes let an existing tab load a fresh shell without discarding its storage.
export const APP_RELEASE = '0.12.7';
const assets = new Map([
  ['/api/app-shell', { path: '/', type: 'text/html; charset=utf-8' }],
  [`/api/app-assets/${APP_RELEASE}/app.js`, { path: '/app.js', type: 'text/javascript; charset=utf-8' }],
  [`/api/app-assets/${APP_RELEASE}/styles.css`, { path: '/styles.css', type: 'text/css; charset=utf-8' }],
  ...['i18n.js', 'calendar.js'].map(file => [`/api/app-assets/${APP_RELEASE}/${file}`, { path: '/' + file, type: 'text/javascript; charset=utf-8' }]),
]);
const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

export async function appShellResponse(request, assetBinding) {
  const url = new URL(request.url);
  const asset = assets.get(url.pathname);
  if (!asset) return null;
  if (!['GET', 'HEAD'].includes(request.method))
    return new Response(null, { status: 405, headers: { ...securityHeaders, Allow: 'GET, HEAD' } });
  // A fresh request drops cookies, conditional cache headers and all user input.
  const upstream = await assetBinding.fetch(new Request(new URL(asset.path, url.origin)));
  if (upstream.status !== 200)
    return new Response(request.method === 'HEAD' ? null : '更新页面暂时无法加载，请稍后刷新。', {
      status: 503, headers: { ...securityHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  const headers = new Headers(upstream.headers);
  for (const name of ['Content-Length', 'Content-Encoding', 'ETag', 'Last-Modified', 'Location', 'Set-Cookie']) headers.delete(name);
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  headers.set('Content-Type', asset.type);
  let content = upstream.body;
  if (asset.path === '/') {
    content = (await upstream.text())
      .replace(/href="\/styles\.css(?:\?[^"\s]*)?"/, `href="/api/app-assets/${APP_RELEASE}/styles.css"`)
      .replace(/src="\/((?:app|i18n|calendar)\.js)(?:\?[^"\s]*)?"/g, (_, file) => `src="/api/app-assets/${APP_RELEASE}/${file}"`);
    content = content.replace('</header>', `</header><p id="app-recovery-version" class="micro" role="status">更新入口 · ${APP_RELEASE}</p>`);
  }
  return new Response(request.method === 'HEAD' ? null : content, { status: 200, headers });
}
