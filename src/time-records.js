const MAX_SPAN = 7 * 86_400_000;
const MAX_NOTE = 1000;
const MAX_EDIT_COUNT = 1_000_000;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 200;

function fail(message, status = 400, helpers = {}) {
  if (helpers.ClientError) throw new helpers.ClientError(message, status);
  const error = new Error(message); error.status = status; throw error;
}

export function normalizeTimeRecords(state) {
  if (!Array.isArray(state.sessionChanges)) state.sessionChanges = [];
  state.timeRecordsVersion = 1;
  return state;
}

function trimChanges(changes) {
  const counts = new Map(), retained = [];
  for (let index = changes.length - 1; index >= 0 && retained.length < 10000; index--) {
    const change = changes[index];
    if (!change || !identifier(change.sessionId)) continue;
    const count = counts.get(change.sessionId) || 0;
    if (count >= 100) continue;
    counts.set(change.sessionId, count + 1);
    retained.push(change);
  }
  return retained.reverse();
}

function snapshot(session) {
  return { taskId: session.taskId, categoryId: session.categoryId ?? null, start: session.start, end: session.end ?? null };
}

function publicSnapshot(value) {
  if (!value || typeof value !== 'object' || !identifier(value.taskId) || !timestamp(value.start)
    || value.categoryId !== null && value.categoryId !== undefined && !identifier(value.categoryId)
    || value.end !== null && value.end !== undefined && (!timestamp(value.end) || value.end < value.start)) return null;
  return snapshot(value);
}

export function publicTimeRecords(state) {
  const safe = [];
  for (const change of Array.isArray(state.sessionChanges) ? state.sessionChanges : []) {
    if (!change || !identifier(change.id) || !identifier(change.sessionId) || !timestamp(change.at)
      || !['create', 'update'].includes(change.kind)) continue;
    const before = change.before === null ? null : publicSnapshot(change.before), after = publicSnapshot(change.after);
    if (!after || change.kind === 'create' && change.before !== null || change.kind === 'update' && !before) continue;
    safe.push({ id: change.id, sessionId: change.sessionId, kind: change.kind, at: change.at, before, after,
      note: typeof change.note === 'string' ? change.note.slice(0, MAX_NOTE) : '' });
  }
  return { sessionChanges: trimChanges(safe) };
}

function sameInterval(left, right, changedAt) {
  if (left.taskId !== right.taskId || (left.categoryId ?? null) !== (right.categoryId ?? null) || left.start !== right.start) return false;
  if ((left.end ?? null) === (right.end ?? null)) return true;
  // Ordinary timer stops and category splits do not create a correction audit.
  // A stop after a later open-record correction must not prevent rolling that
  // correction back to an earlier still-running snapshot.
  return right.end === null && timestamp(left.end) && left.end >= changedAt;
}

// Scheduled reports use only facts known at their cutoff. A later backfill or
// correction may change today's live view, never a delayed historical package.
// Missing retained audits produce an explicit gap instead of present-day data.
export function sessionsAsOf(state, asOf) {
  if (!timestamp(asOf)) fail('统计截止时间无效。');
  const updates = new Map(), malformed = new Set();
  for (const change of Array.isArray(state.sessionChanges) ? state.sessionChanges : []) {
    if (change?.kind !== 'update' || !identifier(change.sessionId)) continue;
    const before = publicSnapshot(change.before), after = publicSnapshot(change.after);
    if (!timestamp(change.at) || !before || !after) {
      if (!timestamp(change.at) || change.at > asOf) malformed.add(change.sessionId);
      continue;
    }
    if (!updates.has(change.sessionId)) updates.set(change.sessionId, []);
    updates.get(change.sessionId).push({ at: change.at, before, after });
  }
  const sessions = [], uncertainSessionIds = [];
  for (const original of state.sessions || []) {
    if (original.entryType === 'manual' && timestamp(original.createdAt) && original.createdAt > asOf) continue;
    if (original.entryType === 'manual' && !timestamp(original.createdAt)) { uncertainSessionIds.push(original.id); continue; }
    const history = updates.get(original.id) || [], late = history.filter(change => change.at > asOf);
    const editedLater = timestamp(original.editedAt) && original.editedAt > asOf;
    const missingEarlyHistory = Number.isSafeInteger(original.editCount) && original.editCount > history.length
      && (!history.length || Math.min(...history.map(change => change.at)) > asOf);
    let uncertain = malformed.has(original.id)
      || editedLater && (!late.length || history.at(-1)?.at !== original.editedAt)
      || (late.length > 0 || editedLater) && missingEarlyHistory;
    const session = structuredClone(original);
    if (!uncertain) for (let index = late.length - 1; index >= 0; index--) {
      const change = late[index];
      if (!sameInterval(session, change.after, change.at)) { uncertain = true; break; }
      Object.assign(session, change.before);
    }
    if (uncertain) { uncertainSessionIds.push(original.id); continue; }
    if (!timestamp(session.start) || session.end !== null && session.end !== undefined
      && (!timestamp(session.end) || session.end < session.start)) { uncertainSessionIds.push(original.id); continue; }
    // A real timer first started after the cutoff was also not known then,
    // including one whose start was moved backwards in a later correction.
    if (timestamp(session.start) && session.start > asOf) continue;
    sessions.push(session);
  }
  return { sessions, complete: uncertainSessionIds.length === 0, uncertainSessionIds };
}

function checkedBody(data, keys, helpers) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !keys.includes(key)))
    fail('计时记录包含不支持的字段，请重新打开记录后填写。', 400, helpers);
  const note = data.note === undefined ? '' : data.note;
  if (typeof note !== 'string' || note.length > MAX_NOTE) fail('修改说明请控制在 1000 字以内。', 400, helpers);
  return note;
}

function checkedInterval(start, end, now, limit, helpers) {
  if (!timestamp(start) || end !== null && !timestamp(end)) fail('开始和结束时间须为有效的时间。', 400, helpers);
  if (start > now || end !== null && end > now) fail('不能记录未来的时间。', 400, helpers);
  if (end !== null && end <= start) fail('结束时间须晚于开始时间。', 400, helpers);
  if ((end ?? now) - start > limit)
    fail(limit > MAX_SPAN ? '修改后的时段不能比原来的超长记录更长，请分段或逐步缩短。'
      : '单段记录最多 7 天，更长的时段请分段记录。', 400, helpers);
}

function assertNoOverlap(state, start, end, now, except, helpers) {
  const until = end ?? now;
  // An active timer beginning exactly now has an empty observed interval.
  if (until <= start) return;
  for (const session of state.sessions || []) {
    if (session === except) continue;
    const otherEnd = session.end ?? now;
    if (!timestamp(session.start) || !timestamp(otherEnd))
      fail('已有记录的时间暂时无法核对，请先修正那段记录。', 409, helpers);
    if (otherEnd <= session.start) continue;
    if (start < otherEnd && session.start < until)
      fail('这个时段与另一段计时重叠，请核对开始和结束时间。', 409, helpers);
  }
}

function appendChange(state, change) {
  state.sessionChanges = trimChanges([...(state.sessionChanges || []), change]);
  state.timeRecordsVersion = 1;
}

export function applyTimeRecordAction(state, action, data, now, id, helpers = {}) {
  if (!['sessions/add', 'sessions/update'].includes(action)) return false;
  if (!timestamp(now) || !identifier(id)) fail('记录标识或当前时间无效，请刷新后重试。', 400, helpers);
  const common = ['start', 'end', 'note', 'expectedRevision', 'requestId'];
  const note = checkedBody(data, [...common, ...(action === 'sessions/add' ? ['taskId', 'categoryId'] : ['sessionId'])], helpers);
  if (action === 'sessions/add') {
    if (!identifier(data.taskId)) fail('请选择有效任务。', 400, helpers);
    const task = state.tasks?.find(item => item.id === data.taskId);
    if (!task || task.source !== 'manual') fail('任务不存在，请刷新后选择。', 404, helpers);
    if (state.sessions?.some(session => session.id === id)) fail('记录标识已存在，请刷新后重试。', 409, helpers);
    if (data.end === null || data.end === undefined) fail('补录需要填写已经结束的实际时段。', 400, helpers);
    const categoryId = own(data, 'categoryId') ? data.categoryId : task.categoryId ?? null;
    if (state.projectBudgetMigration && categoryId !== (task.categoryId ?? null))
      fail('任务所属项目已更新，请刷新后补录。', 409, helpers);
    if (categoryId !== null && (!identifier(categoryId) || !state.categories?.some(item => item.id === categoryId)))
      fail('分类不存在，请选择现有分类或不分类。', 400, helpers);
    checkedInterval(data.start, data.end, now, MAX_SPAN, helpers);
    assertNoOverlap(state, data.start, data.end, now, null, helpers);
    const session = { id, taskId: task.id, categoryId, start: data.start, end: data.end, entryType: 'manual', createdAt: now };
    const change = { id, sessionId: id, kind: 'create', at: now, before: null, after: snapshot(session), note };
    // Persist only after all task, category, interval and overlap checks pass.
    state.sessions.push(session); appendChange(state, change); return true;
  }
  if (!identifier(data.sessionId)) fail('请选择有效的计时记录。', 400, helpers);
  const matches = (state.sessions || []).filter(session => session.id === data.sessionId);
  if (!matches.length) fail('计时记录不存在，请刷新后重试。', 404, helpers);
  if (matches.length !== 1) fail('计时记录标识重复，请先核对记录。', 409, helpers);
  const session = matches[0];
  if (data.end === null && !(session.end === null && state.activeSessionId === session.id))
    fail('已结束的记录不能重新开启，只有当前计时可以保留进行中。', 409, helpers);
  const previousUntil = session.end ?? now;
  const previousSpan = timestamp(session.start) && timestamp(previousUntil) ? previousUntil - session.start : 0;
  const limit = Math.max(MAX_SPAN, previousSpan);
  checkedInterval(data.start, data.end, now, limit, helpers);
  assertNoOverlap(state, data.start, data.end, now, session, helpers);
  if (session.start === data.start && session.end === data.end) return true;
  const before = snapshot(session), after = { ...before, start: data.start, end: data.end };
  const change = { id, sessionId: session.id, kind: 'update', at: now, before, after, note };
  const count = Number.isSafeInteger(session.editCount) && session.editCount >= 0 ? session.editCount : 0;
  Object.assign(session, { start: data.start, end: data.end, editedAt: now, editCount: Math.min(MAX_EDIT_COUNT, count + 1) });
  if (data.end !== null && state.activeSessionId === session.id) state.activeSessionId = null;
  appendChange(state, change); return true;
}
