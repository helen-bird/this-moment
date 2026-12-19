const encoder = new TextEncoder();
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
export async function hash(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function sign(value, secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value))));
}
export function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export async function makeSession(secret, now = Date.now()) {
  const payload = `${now + 30 * 86400000}.${crypto.randomUUID()}`;
  return `${payload}.${await sign(payload, secret)}`;
}
export async function validSession(token, secret, now = Date.now()) {
  if (!secret || !token || token.length > 200) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || !/^\d{13}$/.test(parts[0]) || Number(parts[0]) <= now) return false;
  return equal(parts[2], await sign(`${parts[0]}.${parts[1]}`, secret));
}
export function sessionCookie(request, value, maxAge = 2592000) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `tm_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}
export function readCookie(request) {
  return request.headers.get('Cookie')?.split(';').map(x => x.trim()).find(x => x.startsWith('tm_session='))?.slice(11);
}
