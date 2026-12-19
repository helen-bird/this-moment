// Called inside the journal's concurrency lock. Keep this installation's
// signing key outside the task journal, including all export payloads.
export async function ensurePushKeys(storage, origin) {
  const key = 'push-keypair-v1';
  const saved = await storage.get(key);
  if (saved) return saved;
  if (!origin) throw new Error('Initialize Web Push on the first authenticated visit');
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const keys = {
    VAPID_SUBJECT: new URL(origin).origin,
    VAPID_PRIVATE_KEY: d,
    VAPID_PUBLIC_KEY: btoa(String.fromCharCode(...raw)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
  };
  await storage.put(key, keys);
  return keys;
}
