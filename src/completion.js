import { applyAction, ClientError, publicState } from './core.js';

export async function journalTransaction(journal, action) {
  // SQLite includes every storage call (journal chunks, operation and alarm)
  // within this transaction. Catch *inside* blockConcurrencyWhile so a rolled
  // back validation/storage error does not reset the DO and abort other timers.
  const result = await journal.ctx.blockConcurrencyWhile(async () => {
    try { return { value: await journal.ctx.storage.transaction(action) }; }
    catch (error) { return { error }; }
  });
  if (Object.hasOwn(result, 'error')) throw result.error;
  return result.value;
}

// A completion and the end of its own timer commit together. applyAction
// checks request IDs and the expected revision inside the storage transaction.
export async function completeTaskOperation(journal, data) {
  if (!data || typeof data.requestId !== 'string' || !/^[\w-]{8,80}$/.test(data.requestId)
    || typeof data.taskId !== 'string') throw new ClientError('打卡请求无效。');
  return journalTransaction(journal, async () => {
    const state = await journal.readState(), now = Date.now();
    applyAction(state, 'checkin', data, now);
    await journal.save(state, now);
    return Response.json(publicState(state, now, journal.env.VAPID_PUBLIC_KEY),
      { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  });
}
