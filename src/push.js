import { buildPushPayload } from '@block65/webcrypto-web-push';
import { pushError } from './push-diagnostics.js';

export async function sendPush(subscription, data, vapid, transport = fetch) {
  let payload;
  try {
    payload = await buildPushPayload({ data, options: { ttl: 300, urgency: 'high' } }, subscription, vapid);
  } catch (error) {
    return { endpoint: subscription.endpoint, status: null, accepted: false, uncertain: false, diagnostic: pushError(error, 'prepare') };
  }
  try {
    // Workers only supports follow/manual. Never forward the subscription's
    // encrypted payload or VAPID authorization to a redirect destination.
    const response = await transport(subscription.endpoint, { ...payload, redirect: 'manual', signal: AbortSignal.timeout(8000) });
    const result = { endpoint: subscription.endpoint, status: response.status, accepted: response.ok };
    if (response.status >= 300 && response.status < 400)
      result.diagnostic = { phase: 'transport', code: 'http-redirect', type: 'HTTP' };
    await response.body?.cancel().catch(() => {});
    return result;
  } catch (error) {
    return { endpoint: subscription.endpoint, status: null, accepted: false, uncertain: true, diagnostic: pushError(error, 'transport') };
  }
}
