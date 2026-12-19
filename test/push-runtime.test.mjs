import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Response as LocalResponse } from 'miniflare';

// Exercise the production sender and its real encryption library in workerd.
// All keys are synthetic, and Miniflare intercepts every outbound request.
const runtimeSource = String.raw`
import { sendPush } from './src/push.js';
const encode = value => new TextEncoder().encode(value);
const base64url = value => btoa(String.fromCharCode(...new Uint8Array(value)))
  .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const decode = value => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
async function hkdf(input, salt, info, length) {
  const key = await crypto.subtle.importKey('raw', input, 'HKDF', false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length);
}
async function fixture() {
  const sender = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const receiver = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const receiverPublic = new Uint8Array(await crypto.subtle.exportKey('raw', receiver.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const privateKey = await crypto.subtle.exportKey('jwk', sender.privateKey);
  return {
    sender, receiver, receiverPublic, auth,
    vapid: {
      subject: 'https://example.com/synthetic-test',
      publicKey: base64url(await crypto.subtle.exportKey('raw', sender.publicKey)),
      privateKey: privateKey.d
    },
    subscription: {
      endpoint: 'https://web.push.apple.com/synthetic', expirationTime: null,
      keys: { p256dh: base64url(receiverPublic), auth: base64url(auth) }
    }
  };
}
export default {
  async fetch(request) {
    const mode = new URL(request.url).pathname;
    const f = await fixture();
    const data = { title: '提醒测试到了', body: 'Synthetic notification only', id: 'synthetic-reminder', url: '/' };
    if (mode === '/redirect') {
      const result = await sendPush(f.subscription, data, f.vapid);
      return Response.json(result);
    }
    if (mode === '/prepare-failure') {
      let transportCalls = 0;
      const result = await sendPush(f.subscription, data, { ...f.vapid, privateKey: 'invalid' }, async () => {
        transportCalls++;
        return new Response(null, { status: 201 });
      });
      return Response.json({ result, transportCalls });
    }
    if (mode === '/network-failure') {
      let transportCalls = 0;
      const result = await sendPush(f.subscription, data, f.vapid, async () => {
        transportCalls++;
        throw new TypeError('Synthetic transport failure');
      });
      return Response.json({ result, transportCalls });
    }
    let captured;
    const result = await sendPush(f.subscription, data, f.vapid, async (url, options) => {
      captured = new Request(url, options);
      return new Response(null, { status: 201 });
    });
    if (!captured) return Response.json({ result, captured: false });
    const bytes = new Uint8Array(await captured.arrayBuffer());
    const authorization = captured.headers.get('authorization');
    const parts = /^vapid t=([^,]+), k=(.+)$/.exec(authorization);
    const jwt = parts[1].split('.');
    const claims = JSON.parse(new TextDecoder().decode(decode(jwt[1])));
    const header = JSON.parse(new TextDecoder().decode(decode(jwt[0])));
    const signatureValid = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' }, f.sender.publicKey, decode(jwt[2]), encode(jwt[0] + '.' + jwt[1])
    );
    // Independently decrypt RFC 8291 using native HKDF, rather than library helpers.
    const salt = bytes.slice(0, 16);
    const ephemeralPublic = bytes.slice(21, 21 + bytes[20]);
    const ephemeralKey = await crypto.subtle.importKey('raw', ephemeralPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: ephemeralKey }, f.receiver.privateKey, 256);
    const info = new Uint8Array([...encode('WebPush: info\0'), ...f.receiverPublic, ...ephemeralPublic]);
    const input = await hkdf(shared, f.auth, info, 256);
    const cek = await hkdf(input, salt, encode('Content-Encoding: aes128gcm\0'), 128);
    const nonce = await hkdf(input, salt, encode('Content-Encoding: nonce\0'), 96);
    const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
    const clear = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, bytes.slice(21 + bytes[20])));
    let delimiterIndex = clear.length - 1;
    while (delimiterIndex >= 0 && clear[delimiterIndex] === 0) delimiterIndex--;
    const decrypted = JSON.parse(new TextDecoder().decode(clear.slice(0, delimiterIndex)));
    const now = Math.floor(Date.now() / 1000);
    return Response.json({
      result, captured: true, method: captured.method, redirect: captured.redirect,
      encoding: captured.headers.get('content-encoding'), bytes: bytes.length,
      ttl: captured.headers.get('ttl'), urgency: captured.headers.get('urgency'),
      algorithm: header.alg, signatureValid, audience: claims.aud,
      publicKeyMatches: parts[2] === f.vapid.publicKey,
      expirationValid: claims.exp > now && claims.exp <= now + 86400,
      decryptedMatches: JSON.stringify(decrypted) === JSON.stringify(data),
      delimiter: clear[delimiterIndex]
    });
  }
};
`;

test('production Web Push sender works in the Workers runtime', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bundled = await build({
    stdin: { contents: runtimeSource, resolveDir: root },
    bundle: true, format: 'esm', platform: 'browser', write: false
  });
  const intercepted = [];
  const runtime = new Miniflare(convertV4MiniflareOptions({
    name: 'push-runtime-regression', modules: true,
    script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-25',
    outboundService: async request => {
      intercepted.push(request.url);
      // A followed redirect would produce 201 and a second intercepted request.
      return new URL(request.url).pathname === '/synthetic'
        ? new LocalResponse(null, { status: 302, headers: { Location: 'https://redirect.invalid/destination' } })
        : new LocalResponse(null, { status: 201 });
    }
  }));
  async function run(path) {
    const response = await runtime.dispatchFetch(`https://regression.invalid${path}`);
    assert.equal(response.status, 200);
    return response.json();
  }
  try {
    await t.test('actual encrypted request has valid VAPID and independently decrypts', async () => {
      const result = await run('/crypto');
      assert.equal(result.captured, true, JSON.stringify(result.result));
      assert.equal(result.result.accepted, true);
      assert.equal(result.result.status, 201);
      assert.equal(result.method, 'POST');
      assert.equal(result.redirect, 'manual');
      assert.equal(result.encoding, 'aes128gcm');
      assert.equal(result.bytes, 4096);
      assert.equal(result.ttl, '300');
      assert.equal(result.urgency, 'high');
      assert.equal(result.algorithm, 'ES256');
      assert.equal(result.signatureValid, true);
      assert.equal(result.audience, 'https://web.push.apple.com');
      assert.equal(result.publicKeyMatches, true);
      assert.equal(result.expirationValid, true);
      assert.equal(result.decryptedMatches, true);
      assert.equal(result.delimiter, 2);
      assert.equal(intercepted.length, 0);
    });
    await t.test('a redirect is rejected without forwarding the encrypted request', async () => {
      const result = await run('/redirect');
      assert.equal(result.status, 302);
      assert.equal(result.accepted, false);
      assert.deepEqual(intercepted, ['https://web.push.apple.com/synthetic']);
    });
    await t.test('preparation failures are definite and never call the transport', async () => {
      const { result, transportCalls } = await run('/prepare-failure');
      assert.equal(transportCalls, 0);
      assert.equal(result.accepted, false);
      assert.equal(result.uncertain, false);
    });
    await t.test('transport exceptions remain uncertain and are not retried', async () => {
      const { result, transportCalls } = await run('/network-failure');
      assert.equal(transportCalls, 1);
      assert.equal(result.accepted, false);
      assert.equal(result.uncertain, true);
    });
  } finally {
    await runtime.dispose();
  }
});
