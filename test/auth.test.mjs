import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSession, validSession, readCookie, sessionCookie } from '../src/auth.js';
test('session rejects tampering, expiry, and another signing key', async () => {
  const now = Date.now();
  const token = await makeSession('local-test-secret', now);
  assert.equal(await validSession(token, 'local-test-secret', now), true);
  assert.equal(await validSession(token + 'a', 'local-test-secret', now), false);
  assert.equal(await validSession(token, 'other-secret', now), false);
  assert.equal(await validSession(token, 'local-test-secret', now + 31 * 86400000), false);
});
test('cookie is host scoped, HttpOnly and Secure on HTTPS', () => {
  const request = new Request('https://example.test/', { headers: { Cookie: 'x=y; tm_session=hello' } });
  assert.equal(readCookie(request), 'hello');
  assert.match(sessionCookie(request, 'hello'), /HttpOnly; SameSite=Strict.*Secure/);
});
