// Only return known diagnostic categories. Exception text, subscription endpoints,
// payloads and keys must never appear in the user state or logs.
export function pushError(error, phase) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const names = ['Error', 'TypeError', 'DataError', 'InvalidAccessError', 'NotSupportedError', 'OperationError', 'TimeoutError', 'AbortError'];
  const type = names.includes(error?.name) ? error.name : 'Error';
  let code = phase === 'prepare' ? 'payload-preparation' : 'transport-error';
  if (/Vapid .* is empty/.test(message)) code = 'missing-vapid-configuration';
  else if (/extractab/i.test(message)) code = 'key-not-extractable';
  else if (/p256dh|auth secret|P-256 point/.test(message)) code = 'invalid-subscription-key';
  else if (/Expected.*Uint8Array|Expected.*ArrayBuffer/.test(message)) code = 'crypto-buffer-type';
  else if (/Payload is/.test(message)) code = 'payload-too-large';
  else if (/usages|usage/.test(message)) code = 'key-usage';
  else if (/jwk|JSON Web Key/i.test(message)) code = 'invalid-signing-key';
  else if (type === 'TimeoutError' || type === 'AbortError') code = 'transport-timeout';
  return { phase, code, type };
}

export function deliverySummary(delivery) {
  return { status: delivery.status, accepted: delivery.accepted, uncertain: !!delivery.uncertain,
    ...(delivery.diagnostic ? { diagnostic: delivery.diagnostic } : {}) };
}
