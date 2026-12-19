import { DurableObject } from 'cloudflare:workers';
import { buildPushPayload } from '@block65/webcrypto-web-push';
import { initialState, normalizeState, applyAction, reconcileSchedule, publicState, ClientError } from './core.js';
import { hash, equal, makeSession, validSession, sessionCookie, readCookie } from './auth.js';
import { pushError, deliverySummary } from './push-diagnostics.js';
import { sendPush } from './push.js';
import { buildAnalytics, prepareInsight, runInsight, validateInsightOutput, INSIGHT_MODEL } from './insights.js';
import { readJournal, writeJournal } from './journal-storage.js';
import { completeTaskOperation, journalTransaction } from './completion.js';
import { appShellResponse } from './app-shell.js';
import { ensurePushKeys } from './push-keys.js';
import { createDeepSeek } from './deepseek.js';
import { nextReviewAlarm } from './review-schedule.js';
import { claimScheduledReview, runScheduledReview, readReviewPackage, publicReviewRecord } from './reviews.js';
import { taskReminderMessage } from './task-reminders.js';
import { migrateProjectBudgets } from './project-budgets.js';
const json = (data, status = 200, headers = {}) => Response.json(data, {
  status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers }
});
async function body(request) {
  if (!request.headers.get('Content-Type')?.includes('application/json')) throw new ClientError('仅接受 JSON 请求。', 415);
  const text = await request.text();
  const limit = new URL(request.url).pathname === '/api/day-plan' ? 262144 : 16384;
  if (text.length > limit) throw new ClientError('请求过大。', 413);
  try { return JSON.parse(text); } catch { throw new ClientError('请求格式无效。'); }
}
function cleanSubscription(data) {
  let url;
  try { url = new URL(data.endpoint); } catch { throw new ClientError('通知订阅地址无效。'); }
  const hosts = ['fcm.googleapis.com', 'web.push.apple.com', 'updates.push.services.mozilla.com'];
  const allowed = hosts.includes(url.hostname) || url.hostname.endsWith('.push.apple.com') || url.hostname.endsWith('.notify.windows.com');
  if (!allowed || url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || url.hash)
    throw new ClientError('不支持此通知服务地址。');
  const keys = data.keys;
  if (!keys || !/^[A-Za-z0-9_-]{86,88}$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]{22,24}$/.test(keys.auth))
    throw new ClientError('通知订阅密钥无效。');
  return { endpoint: url.href, expirationTime: null, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

function englishReminder(claimed) {
  if (claimed.kind === 'test') return { title: 'Test reminder', body: 'Open This Moment to confirm you received this reminder.' };
  if (claimed.kind === 'shortfall') {
    const { deadlineTime, tasks } = claimed.shortfall;
    const preview = tasks.slice(0, 3).map(task => `${task.title.slice(0, 30)}: ${Math.ceil(task.remainingSeconds / 60)} min left`).join(' · ');
    return { title: `Time budgets to check before ${deadlineTime}`, body: preview };
  }
  return { title: 'Daily time budget reached', body: `${claimed.taskTitle || 'Your task'} reached its goal for today. The timer keeps running until you stop it.` };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      const shell = await appShellResponse(request, env.ASSETS);
      if (shell) return shell;
      if (!['GET', 'POST'].includes(request.method)) return json({ error: '方法不支持。' }, 405);
      if (request.method === 'POST' && request.headers.get('Origin') !== url.origin)
        return json({ error: '请从本应用发起操作。' }, 403);
      // A private, random Worker secret is the only setup input. Never let
      // the first visitor claim a new installation or use an example password.
      const code = env.THIS_MOMENT_ACCESS_CODE;
      if (typeof code !== 'string' || code.length < 24 || code.length > 128 || code !== code.trim())
        return json({ code: 'access-code-setup', error: 'Set THIS_MOMENT_ACCESS_CODE (24–128 characters) in Worker secrets. 请先配置访问码。' }, 503);
      if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
        return json({ error: 'HTTPS required' }, 403);
      // Domain separation keeps the login comparison digest out of cookies.
      // Rotating the access code also invalidates previously issued sessions.
      const sessionKey = await hash('this-moment/session/v1/' + url.origin + '/' + code);
      const journal = env.JOURNAL.get(env.JOURNAL.idFromName('owner-v1'));
      if (url.pathname === '/api/login' && request.method === 'POST') {
        const data = await body(request);
        const address = request.headers.get('CF-Connecting-IP') || 'local';
        const passed = typeof data?.accessCode === 'string' && data.accessCode.length <= 128 && equal(await hash(data.accessCode), await hash(code));
        const allowed = await journal.loginAttempt(await hash(address), passed);
        if (!allowed) return json({ error: '尝试过于频繁，请 10 分钟后重试。' }, 429);
        if (!passed) return json({ error: '访问口令不正确。' }, 401);
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, await makeSession(sessionKey)) });
      }
      if (!await validSession(readCookie(request), sessionKey)) return json({ error: '请输入访问口令。' }, 401);
      if (url.pathname === '/api/logout' && request.method === 'POST')
        return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(request, '', 0) });
      return journal.fetch(request);
    } catch (error) {
      return json({ error: error instanceof ClientError ? error.message : '操作未确认完成，请刷新核对后重试。' }, error.status || 500);
    }
  }
};

export class TimeJournal extends DurableObject {
  constructor(ctx, env) {
    super(ctx, { ...env, AI: createDeepSeek(env.DEEPSEEK_API_KEY) });
  }

  async loadPushKeys(origin) {
    if (this.env.VAPID_PUBLIC_KEY) return;
    const keys = await this.ctx.blockConcurrencyWhile(() => ensurePushKeys(this.ctx.storage, origin));
    Object.assign(this.env, keys);
  }

  async readState() {
    const now = Date.now();
    const stored = await readJournal(this.ctx.storage);
    const migrate = stored?.schemaVersion !== 3 || stored?.reviewPlan?.version !== 1 || stored?.nativeSchemaVersion !== 1
      || stored?.taskPlanningVersion !== 1 || stored?.timeRecordsVersion !== 1;
    const state = normalizeState(stored || initialState(), now);
    const budgetMigration = migrateProjectBudgets(state, now);
    if (migrate || budgetMigration) await this.save(state, now);
    return state;
  }

  async loginAttempt(address, passed) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      let attempts = await this.ctx.storage.get('loginAttempts') || {};
      attempts = Object.fromEntries(Object.entries(attempts).filter(([, v]) => v.until > now));
      const record = attempts[address] || { count: 0, until: now + 600000 };
      if (record.count >= 10) return false;
      if (passed) delete attempts[address];
      else { record.count++; attempts[address] = record; }
      // Keep this small even if the public login endpoint is visited by many addresses.
      if (Object.keys(attempts).length > 1000) return false;
      await this.ctx.storage.put('loginAttempts', attempts);
      return true;
    });
  }

  async save(state, now = Date.now()) {
    let next = reconcileSchedule(state, now);
    next = Math.min(next ?? Infinity, nextReviewAlarm(state, now));
    await writeJournal(this.ctx.storage, state);
    if (!Number.isFinite(next)) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    await this.loadPushKeys(new URL(request.url).origin);
    if (request.method === 'POST' && ['/api/insights', '/api/tasks/complete'].includes(path)) {
      try {
        const data = await body(request);
        if (path === '/api/tasks/complete') return await completeTaskOperation(this, data);
        return await this.insightOperation(data);
      } catch (error) {
        return this.ctx.blockConcurrencyWhile(async () => json({ error: error instanceof ClientError ? error.message : '操作未确认完成，请刷新核对。',
          ...(path === '/api/tasks/complete' && error instanceof ClientError && error.code === 'completion-revision-conflict'
            ? { code: error.code } : {}),
          definitive: error instanceof ClientError, state: publicState(await this.readState(), Date.now(), this.env.VAPID_PUBLIC_KEY) }, error.status || 500));
      }
    }
    return this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.readState();
      try {
        if (request.method === 'GET' && path.startsWith('/api/attachments/')) {
          const id=path.slice('/api/attachments/'.length), file=state.taskAttachmentFiles?.[id];
          if (!/^[a-f0-9]{64}$/.test(id) || !file) throw new ClientError('附件不存在。',404);
          let chunk=0; const storage=this.ctx.storage;
          const stream=new ReadableStream({async pull(controller){if(chunk>=file.chunkCount){controller.close();return;}const bytes=await storage.get(`attachment:${id}:${chunk++}`);if(!(bytes instanceof Uint8Array)){controller.error(new Error('Attachment data unavailable'));return;}controller.enqueue(bytes);}});
          return new Response(stream, {headers:{'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
        }
        if (request.method === 'GET' && path === '/api/state') return json(publicState(state, Date.now(), this.env.VAPID_PUBLIC_KEY));
        if (request.method === 'GET' && path === '/api/reviews')
          return json(await readReviewPackage(state, new URL(request.url).searchParams, Date.now(), this.ctx.storage));
        if (request.method === 'GET' && path === '/api/insights/status') {
          const requestId = new URL(request.url).searchParams.get('requestId');
          if (!requestId || !/^[\w-]{8,80}$/.test(requestId)) throw new ClientError('请求标识无效。');
          const operation = await this.ctx.storage.get(`operation:${requestId}`);
          if (operation && operation.kind !== 'insight') throw new ClientError('请求类型不符。', 409);
          const status = !operation ? 'not-found' : operation.status === 'running' && Date.now() - operation.startedAt >= 90_000 ? 'expired' : operation.status;
          return json({ status, definitive: status !== 'running',
            ...(operation?.error ? { error: operation.error } : {}), state: publicState(state, Date.now(), this.env.VAPID_PUBLIC_KEY) });
        }
        if (request.method === 'GET' && path === '/api/analytics') {
          const params = new URL(request.url).searchParams;
          return json(buildAnalytics(state, { kind: params.get('kind') || 'day', date: params.get('date') || undefined }, Date.now()));
        }
        if (request.method === 'GET' && path === '/api/push/diagnostics') {
          const devices = await Promise.all(state.subscriptions.map(async subscription => {
            const service = new URL(subscription.endpoint).hostname;
            try {
              const payload = await buildPushPayload({ data: { title: '通知配置检查', body: '仅检查加密，不发送。' } }, subscription, {
                subject: this.env.VAPID_SUBJECT, publicKey: this.env.VAPID_PUBLIC_KEY, privateKey: this.env.VAPID_PRIVATE_KEY
              });
              return { service, prepared: true, bytes: payload.body.byteLength };
            } catch (error) { return { service, prepared: false, diagnostic: pushError(error, 'prepare') }; }
          }));
          return json({ configured: { publicKey: !!this.env.VAPID_PUBLIC_KEY, privateKey: !!this.env.VAPID_PRIVATE_KEY, subject: !!this.env.VAPID_SUBJECT },
            devices, reminders: state.reminders.slice(-10).map(r => ({ id: r.id, kind: r.kind, status: r.status, deliveries: (r.deliveries || []).map(deliverySummary) })) });
        }
        if (request.method === 'GET' && path === '/api/export') return json({
          exportedAt: new Date().toISOString(), ...publicState(state, Date.now(), null), attachments: state.taskAttachmentFiles || {}, reviews: state.reviews.map(job => publicReviewRecord(job)),
          dayPlans: state.dayPlans || {},
          ...(state.projectBudgetMigration ? { projectBudgetMigration: state.projectBudgetMigration } : {})
        }, 200, { 'Content-Disposition': 'attachment; filename="time-records.json"' });
        if (request.method !== 'POST') throw new ClientError('入口不存在。', 404);
        const data = await body(request);
        if (path === '/api/push/status' || path === '/api/push/disable') {
          const subscribed = state.subscriptions.some(item => item.endpoint === data.endpoint);
          if (subscribed && path.endsWith('/disable')) {
            state.subscriptions = state.subscriptions.filter(item => item.endpoint !== data.endpoint);
            state.revision++;
            await this.save(state);
          }
          return json({ subscribed: subscribed && path.endsWith('/status') });
        }
        if (path === '/api/push/subscribe') {
          if (!this.env.VAPID_PUBLIC_KEY || !this.env.VAPID_PRIVATE_KEY) throw new ClientError('通知服务尚未配置。', 503);
          const subscription = cleanSubscription(data);
          const index = state.subscriptions.findIndex(s => s.endpoint === subscription.endpoint);
          if (index >= 0) state.subscriptions[index] = subscription;
          else {
            if (state.subscriptions.length >= 5) throw new ClientError('最多支持 5 台通知设备。');
            state.subscriptions.push(subscription);
          }
          state.revision++;
        } else if (path === '/api/push/receipt') {
          const reminder = state.reminders.find(r => r.id === data.id);
          if (reminder && !['scheduled', 'cancelled', 'skipped'].includes(reminder.status)) {
            reminder.displayedAt ||= Date.now();
            reminder.status = 'displayed';
            state.revision++;
          }
        } else {
          const simple = { '/api/tasks': 'tasks', '/api/tasks/update': 'tasks/update', '/api/tasks/delete': 'tasks/delete', '/api/day-plan': 'day-plan',
            '/api/sessions/add': 'sessions/add', '/api/sessions/update': 'sessions/update',
            '/api/tasks/reschedule': 'tasks/reschedule',
            '/api/tasks/reschedule/undo': 'tasks/reschedule/undo',
            '/api/tasks/comments/add': 'tasks/comments/add', '/api/tasks/comments/update': 'tasks/comments/update',
            '/api/tasks/comments/delete': 'tasks/comments/delete', '/api/tasks/comments/restore': 'tasks/comments/restore',
            '/api/tasks/restore': 'tasks/restore', '/api/tasks/reopen': 'tasks/reopen',
            '/api/projects': 'projects', '/api/projects/update': 'projects/update',
            '/api/categories': 'categories', '/api/categories/update': 'categories/update', '/api/settings': 'settings', '/api/feedback': 'feedback', '/api/start': 'start', '/api/stop': 'stop', '/api/push/test': 'test' };
          const match = /^\/api\/reminders\/([^/]+)\/(confirm|cancel)$/.exec(path);
          const action = simple[path] || match?.[2];
          if (!action) throw new ClientError('入口不存在。', 404);
          if (match) {
            try { data.reminderId = decodeURIComponent(match[1]); }
            catch { throw new ClientError('提醒标识无效。'); }
          }
          // Let the task draft identify the exact project it just created,
          // including recovery after a lost response. The request ledger still
          // deduplicates this write before applying any action.
          applyAction(state, action, data, Date.now(), action === 'projects' ? data.requestId : undefined);
        }
        await this.save(state);
        const createdTaskId = path === '/api/tasks' ? state.requests[data.requestId]?.result?.taskId : null;
        return json({ ...publicState(state, Date.now(), this.env.VAPID_PUBLIC_KEY),
          ...(typeof createdTaskId === 'string' ? { requestResult: { requestId: data.requestId, taskId: createdTaskId } } : {}) });
      } catch (error) {
        return json({ error: error instanceof ClientError ? error.message : '操作未确认完成，请刷新核对。',
          ...(error instanceof ClientError && error.code === 'timer-revision-conflict'
            ? { code: error.code, definitive: true } : {}),
          state: publicState(state, Date.now(), this.env.VAPID_PUBLIC_KEY) }, error.status || 500);
      }
    });
  }

  // Reserve each request before calling an optional external provider.
  async reserveOperation(kind, data, setup) {
    if (!data || typeof data.requestId !== 'string' || !/^[\w-]{8,80}$/.test(data.requestId)) throw new ClientError('请求标识无效。');
    const signature = await hash(JSON.stringify({ kind, ...data }));
    return journalTransaction(this, async () => {
      const state = await this.readState(), now = Date.now();
      const operationKey = `operation:${data.requestId}`;
      const existing = await this.ctx.storage.get(operationKey);
      if (existing) {
        if (existing.signature !== signature) throw new ClientError('重复请求的内容不一致。', 409);
        if (existing.status === 'done') return { response: json(publicState(state, now, this.env.VAPID_PUBLIC_KEY)) };
        if (existing.status === 'running' && now - existing.startedAt < 90_000)
          return { response: json({ error: '正在处理这次请求，请稍后确认结果。', inProgress: true, state: publicState(state, now, this.env.VAPID_PUBLIC_KEY) }, 409) };
        return { response: json({ error: existing.error || '上次处理未确认完成，请重新发起；已有计时和记录不受影响。', definitive: true,
          state: publicState(state, now, this.env.VAPID_PUBLIC_KEY) }, existing.httpStatus || 503) };
      }
      const running = await this.ctx.storage.get(`running:${kind}`);
      if (running && now - running.startedAt < 90_000)
        return { response: json({ error: '已有同类请求正在处理，请稍后重试。', definitive: true, state: publicState(state, now, this.env.VAPID_PUBLIC_KEY) }, 409) };
      const payload = await setup(state, now);
      await this.ctx.storage.put(operationKey, { kind, signature, status: 'running', startedAt: now });
      await this.ctx.storage.put(`running:${kind}`, { requestId: data.requestId, startedAt: now });
      await this.save(state, now);
      return { payload, requestId: data.requestId, signature };
    });
  }

  async finishOperation(reservation, merge, failure = null) {
    return journalTransaction(this, async () => {
      const state = await this.readState(), now = Date.now();
      const operation = await this.ctx.storage.get(`operation:${reservation.requestId}`);
      if (!operation || operation.signature !== reservation.signature || operation.status !== 'running')
        return json({ error: '请求状态已变化，请刷新确认。', definitive: true, state: publicState(state, now, this.env.VAPID_PUBLIC_KEY) }, 409);
      let error = failure;
      if (!error) {
        try { await merge(state, now); }
        catch (caught) {
          // Storage/runtime failures must abort all merged state and credential
          // writes. Only a deliberate validation rejection can be committed.
          if (!(caught instanceof ClientError)) throw caught;
          error = caught;
        }
      }
      if (error) {
        operation.status = 'failed';
        operation.error = error instanceof ClientError ? error.message : '处理暂未完成，请稍后重新尝试。';
        operation.httpStatus = error.status || 503;
      } else operation.status = 'done';
      operation.finishedAt = now;
      state.revision++;
      await this.ctx.storage.put(`operation:${reservation.requestId}`, operation);
      const running = await this.ctx.storage.get(`running:${operation.kind}`);
      if (running?.requestId === reservation.requestId) await this.ctx.storage.put(`running:${operation.kind}`, null);
      await this.save(state, now);
      const result = publicState(state, now, this.env.VAPID_PUBLIC_KEY);
      return error ? json({ error: operation.error, definitive: true, state: result }, operation.httpStatus) : json(result);
    });
  }

  async insightOperation(data) {
    const reservation = await this.reserveOperation('insight', data, (state, now) => {
      if (data.kind !== 'recommendation') throw new ClientError('日周复盘会按设定时间生成，不能手动更新。', 405);
      if (!this.env.AI) throw new ClientError('DeepSeek 尚未配置，计时和统计仍可使用。', 503);
      const prepared = prepareInsight(state, data, now);
      const day = new Date(now).toISOString().slice(0, 10);
      if (state.aiUsage?.day !== day) state.aiUsage = { day, count: 0 };
      if (state.aiUsage.count >= 20) throw new ClientError('今日分析次数已用完，明天再试。', 429);
      state.aiUsage.count++;
      return { prepared };
    });
    if (reservation.response) return reservation.response;
    try {
      const output = await runInsight(this.env.AI, reservation.payload.prepared);
      return await this.finishOperation(reservation, (state, now) => {
        const fresh = prepareInsight(state, data, now);
        try { validateInsightOutput(output, fresh.context); }
        catch { throw new ClientError('计时或待办已变化，这次建议已过时，请重新生成。', 409); }
        const context = reservation.payload.prepared.context;
        state.insights.push({ id: crypto.randomUUID(), kind: context.kind, date: context.date, createdAt: now,
          provider: 'deepseek', model: INSIGHT_MODEL,
          ...(context.kind === 'recommendation' ? { availableMinutes: context.availableMinutes, coverage: context.coverage } : {}), output });
        state.insights = state.insights.slice(-90);
      });
    } catch (error) { return this.finishOperation(reservation, null, error); }
  }

  async alarm() {
    await this.loadPushKeys();
    const claimed = await journalTransaction(this, async () => {
      const state = await this.readState();
      const now = Date.now();
      reconcileSchedule(state, now);
      const reminder = state.reminders.find(r => r.status === 'scheduled' && r.dueAt <= now);
      if (!reminder) {
        const review = await claimScheduledReview(state, now, this.ctx.storage, !!this.env.AI);
        if (review) { await this.save(state, now); return review; }
        await this.save(state, now);
        return null;
      }
      const subscriptions = structuredClone(state.subscriptions);
      // Claim one reminder and persist its recipients before external effects. A crash
      // leaves an uncertain result, never a scheduled reminder that blindly resends.
      reminder.attemptedAt = now;
      reminder.deliveries = subscriptions.map(s => ({ endpoint: s.endpoint, status: null, accepted: false, uncertain: true }));
      reminder.status = 'uncertain';
      reminder.error = '发送结果尚未确认。';
      state.revision++;
      await this.save(state, now);
      return { id: reminder.id, kind: reminder.kind, dueAt: reminder.dueAt,
        taskTitle: reminder.targetTitle || state.tasks.find(t => t.id === reminder.taskId)?.title,
        occurrenceDate: reminder.occurrenceDate, dueTime: reminder.dueTime, reminderMinutes: reminder.reminderMinutes,
        shortfall: reminder.shortfall, subscriptions, language: state.settings.language };
    });
    if (!claimed) return;
    if (claimed.type === 'review') return runScheduledReview(this, claimed);
    const message = claimed.language === 'en' && claimed.kind !== 'task-due'
      ? englishReminder(claimed)
      : claimed.kind === 'test'
      ? { title: '提醒测试到了', body: '返回应用，点“我收到了”记录这次结果。' }
      : claimed.kind === 'task-due' ? taskReminderMessage(claimed)
      : claimed.kind === 'shortfall'
        ? { title: `在 ${claimed.shortfall.deadlineTime} 前，优先安排还未达标的项目`,
          body: `${claimed.shortfall.tasks.slice(0, 3).map(task => `${task.title.slice(0, 30)}还差${Math.ceil(task.remainingSeconds / 60)}分钟`).join('；')}${claimed.shortfall.tasks.length > 3 ? `，另有${claimed.shortfall.tasks.length - 3}项` : ''}。预算共差${Math.ceil(claimed.shortfall.remainingSeconds / 60)}分钟，距截止还有${Math.max(0, Math.ceil((claimed.shortfall.deadlineAt - Date.now()) / 60000))}分钟。` }
        : { title: '今天的时间预算已达标', body: `「${claimed.taskTitle || '当前任务'}」已达到今日目标，可以考虑换一件事。计时会继续，直到你主动结束。` };
    // Network waits must not hold the Durable Object's 30-second concurrency lock.
    // At most five subscriptions are allowed; send in parallel with bounded waits.
    const deliveries = await Promise.all(claimed.subscriptions.map(subscription => sendPush(subscription,
      { ...message, id: claimed.id, url: '/', dueAt: claimed.dueAt },
      { subject: this.env.VAPID_SUBJECT, publicKey: this.env.VAPID_PUBLIC_KEY, privateKey: this.env.VAPID_PRIVATE_KEY })));

    await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.readState();
      const reminder = state.reminders.find(r => r.id === claimed.id);
      if (!reminder) return;
      reminder.deliveries = deliveries;
      state.subscriptions = state.subscriptions.filter(subscription => !deliveries.some(delivery => {
        if (![404, 410].includes(delivery.status) || delivery.endpoint !== subscription.endpoint) return false;
        const original = claimed.subscriptions.find(s => s.endpoint === delivery.endpoint);
        return original.keys.p256dh === subscription.keys.p256dh && original.keys.auth === subscription.keys.auth;
      }));
      if (deliveries.some(d => d.accepted)) {
        reminder.acceptedAt ||= Date.now();
        if (reminder.status !== 'displayed') reminder.status = 'accepted';
        delete reminder.error;
      } else if (reminder.status === 'displayed') {
        delete reminder.error;
      } else if (deliveries.some(d => d.uncertain)) {
        reminder.status = 'uncertain';
        reminder.error = '推送结果不确定；为避免重复提醒，没有自动重新发送。';
      } else {
        reminder.status = 'failed';
        reminder.error = deliveries.some(d => d.diagnostic?.phase === 'prepare')
          ? '服务器未能生成通知，尚未发送；无需重新设置手机权限。'
          : deliveries.length && deliveries.every(d => [404, 410].includes(d.status))
            ? '设备订阅已失效，请重新连接此设备提醒。'
            : deliveries.length ? '通知服务未接受这次提醒，请稍后重新测试。' : '没有已启用通知的设备。';
      }
      state.revision++;
      await this.save(state);
    });
  }
}
