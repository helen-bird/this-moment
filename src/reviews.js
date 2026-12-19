import { ClientError } from './core.js';
import { buildAnalytics, prepareInsight, runInsight, validateInsightOutput, INSIGHT_MODEL } from './insights.js';
import { advanceReviewSlot, latestDueReviewSlot, reviewSlot } from './review-schedule.js';
import { journalTransaction } from './completion.js';
import { sessionsAsOf } from './time-records.js';
import { DEFAULT_TIMEZONE, calendarWeekday, calendarDateValue, calendarDateStart, dateKey } from './calendar.js';

const ledgerKey = key => `review-ledger:${key}`;
const ledgerValue = job => ({ status: job.status, kind: job.kind, date: job.date, scheduledAt: job.scheduledAt,
  periodStart: job.periodStart, periodEnd: job.periodEnd, reportId: job.report?.id || null });
const safeReport = report => report ? Object.fromEntries(['id', 'kind', 'date', 'createdAt', 'output', 'provider', 'model', 'reviewPresentationVersion', 'language']
  .filter(key => report[key] !== undefined).map(key => [key, report[key]])) : null;

export function publicReviewRecord(job, now = Date.now()) {
  return { kind: job.kind, date: job.date,
    status: job.status === 'running' && job.runningUntil <= now ? 'uncertain' : job.status,
    scheduledAt: job.scheduledAt, asOf: job.asOf, generatedAt: job.report?.createdAt || null,
    report: safeReport(job.report), analytics: job.analytics || null,
    error: job.status === 'running' && job.runningUntil <= now ? '本期分析结果未确认，不会重复生成。' : job.error || null };
}

function retainReviewPackages(state) {
  const settled = state.reviews.filter(job => job.status !== 'running');
  const keep = new Set(settled.slice(-90).map(job => job.key));
  state.reviews = state.reviews.filter(job => job.status === 'running' || keep.has(job.key));
}

// Called inside the existing alarm transaction. No external inference happens
// until the ledger, frozen package and analysis reservation have all committed.
export async function claimScheduledReview(state, now, storage, configured) {
  for (const job of state.reviews) {
    if (job.status !== 'running' || job.runningUntil > now) continue;
    job.status = 'uncertain';
    job.error = '本期分析结果未确认，不会重复生成；已保留固定统计。';
    delete job.prepared;
    await storage.put(ledgerKey(job.key), ledgerValue(job));
    state.revision++;
  }
  retainReviewPackages(state);
  const due = Object.values(state.reviewPlan.cursors).filter(slot => slot.scheduledAt <= now)
    .sort((a, b) => a.scheduledAt - b.scheduledAt || a.kind.localeCompare(b.kind))[0];
  if (!due) return null;
  const slot = latestDueReviewSlot(due, now, state.settings);
  const existing = await storage.get(ledgerKey(slot.key));
  advanceReviewSlot(state, slot, now);
  if (existing) { state.revision++; return { type: 'review', key: slot.key, skip: true }; }
  const timezone = slot.timezone || DEFAULT_TIMEZONE;
  const snapshotWeekStart = slot.kind === 'week' ? calendarWeekday(slot.date) : state.settings.weekStart;
  // A late alarm must use the recording history known at its promised cutoff.
  // A manual entry made afterwards may describe earlier time; live statistics
  // include it immediately, while this fixed package keeps its original basis.
  const recordingSnapshot = sessionsAsOf(state, slot.scheduledAt);
  const snapshotState = { ...state, sessions: recordingSnapshot.sessions,
    settings: { ...state.settings, weekStart: snapshotWeekStart, timezone } };
  const job = { ...slot, asOf: slot.scheduledAt, capturedAt: now, weekStart: snapshotWeekStart,
    status: 'running', runningUntil: now + 90_000, report: null, analytics: null };
  const legacy = state.insights.filter(item => item.kind === slot.kind && item.date === slot.date).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (legacy) {
    job.status = 'legacy'; job.report = structuredClone(safeReport(legacy));
  } else {
    job.analytics = structuredClone(buildAnalytics(snapshotState, { kind: slot.kind, date: slot.date }, job.asOf));
    if (slot.kind === 'day' && recordingSnapshot.complete) {
      const accumulated = buildAnalytics(snapshotState, { kind: 'week', date: slot.date, includeRhythm: false }, job.asOf);
      job.analytics.accumulation = { kind: 'week', date: accumulated.date, throughDate: slot.date,
        asOf: job.asOf, totalSeconds: accumulated.totalSeconds, recordedDays: accumulated.recordedDays };
    }
    if (!recordingSnapshot.complete) job.analytics.timeRecordCoverage = {
      complete: false, omittedSessionCount: recordingSnapshot.uncertainSessionIds.length,
    };
    if (!recordingSnapshot.complete) {
      job.status = 'failed'; job.error = '部分旧计时的修改历史已超出保留范围，本期只保留可确认的统计，未生成AI建议。';
    }
    else if (!(job.analytics.totalSeconds > 0 || job.analytics.checkinCount > 0 || job.analytics.progressRecordCount > 0)) job.status = 'empty';
    else if (!configured) job.status = 'statistics';
    else {
      const day = new Date(now).toISOString().slice(0, 10);
      if (state.aiUsage?.day !== day) state.aiUsage = { day, count: 0 };
      if (state.aiUsage.count >= 20) { job.status = 'failed'; job.error = '今日分析次数已用完，本期保留固定统计。'; }
      else {
        try {
          job.prepared = prepareInsight(snapshotState, { kind: slot.kind, date: slot.date }, job.asOf);
          state.aiUsage.count++;
        } catch (error) {
          job.status = 'failed'; job.error = error instanceof ClientError ? error.message : '本期记录暂不能用于分析，已保留固定统计。';
        }
      }
    }
  }
  state.reviews.push(job);
  retainReviewPackages(state);
  state.revision++;
  await storage.put(ledgerKey(job.key), ledgerValue(job));
  return { type: 'review', key: job.key, skip: job.status !== 'running', prepared: structuredClone(job.prepared) };
}

export async function runScheduledReview(journal, claimed) {
  if (claimed.skip) return;
  let output, failure;
  try {
    output = await runInsight(journal.env.AI, claimed.prepared);
  }
  catch (error) { failure = error instanceof ClientError ? error.message : '本期分析暂未完成，已保留固定统计。'; }
  return journalTransaction(journal, async () => {
    const state = await journal.readState(), now = Date.now();
    const job = state.reviews.find(item => item.key === claimed.key);
    if (!job || job.status !== 'running' || job.runningUntil <= now || job.report) return;
    if (!failure) {
      try { validateInsightOutput(output, claimed.prepared.context); }
      catch { failure = '本期分析结果不符合要求，已保留固定统计。'; }
    }
    if (failure) { job.status = 'failed'; job.error = failure; }
    else {
      job.report = { id: job.key, kind: job.kind, date: job.date, createdAt: now,
        provider: 'deepseek', model: INSIGHT_MODEL, output,
        ...(claimed.prepared.context.language ? { language: claimed.prepared.context.language } : {}),
        ...(claimed.prepared.context.reviewPresentationVersion !== undefined
          ? { reviewPresentationVersion: claimed.prepared.context.reviewPresentationVersion } : {}) };
      job.status = 'ready';
      delete job.error;
      state.insights.push(structuredClone(job.report));
      state.insights = state.insights.slice(-90);
    }
    delete job.prepared;
    job.finishedAt = now;
    retainReviewPackages(state);
    state.revision++;
    await journal.ctx.storage.put(ledgerKey(job.key), ledgerValue(job));
    await journal.save(state, now);
  });
}

export async function readReviewPackage(state, params, now, storage) {
  const timezone = state.settings.timezone;
  const today = dateKey(now, timezone);
  const kind = params.get('kind') || 'day', date = params.get('date') || today;
  if (!['day', 'week'].includes(kind) || !Number.isFinite(calendarDateValue(date)) || date > today)
    throw new ClientError('请选择有效的复盘周期和日期。');
  const packages = state.reviews.filter(job => job.kind === kind);
  const legacy = state.insights.filter(item => item.kind === kind);
  // A newer empty/failed/running package must remain visible; redirecting to
  // yesterday's successful advice would conceal this period's actual status.
  const latestDate = [...packages.map(job => job.date), ...legacy.map(item => item.date)]
    .filter(value => value <= today).sort().at(-1) || null;
  // Exact identities win; original week boundaries remain readable after a
  // later settings change rather than silently regrouping an old package.
  const job = packages.find(item => item.date === date) || (kind === 'week' ? packages.filter(item => {
    const timestamp = calendarDateStart(date, item.timezone || item.analytics?.timezone || DEFAULT_TIMEZONE);
    return timestamp >= item.periodStart && timestamp < item.periodEnd;
  }).sort((a, b) => b.scheduledAt - a.scheduledAt)[0] : null);
  const nextAt = state.reviewPlan.cursors[kind].scheduledAt;
  if (job) return { ...publicReviewRecord(job, now), latestDate, nextAt };
  const slot = reviewSlot(kind, calendarDateStart(date, timezone), state.settings);
  const old = legacy.filter(item => item.date === date || item.date === slot.date).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (old) return { kind, date: old.date, status: 'legacy', scheduledAt: null, asOf: null, generatedAt: old.createdAt,
    report: safeReport(old), analytics: null, error: null, latestDate, nextAt };
  const ledger = await storage.get(ledgerKey(slot.key));
  const scheduled = slot.scheduledAt >= state.reviewPlan.enabledAt && slot.key === state.reviewPlan.cursors[kind].key;
  return { kind, date: slot.date, status: ledger ? 'expired' : scheduled ? 'scheduled' : 'not-scheduled',
    scheduledAt: scheduled ? slot.scheduledAt : null, asOf: null, generatedAt: null, report: null, analytics: null,
    error: ledger ? '该复盘已超出最近90期的保存范围，不会重复生成。' : null, latestDate, nextAt };
}
