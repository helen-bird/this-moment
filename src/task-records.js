// The caller owns request IDs and revisions.
const COMMENT_LIMIT = 500;
const TOTAL_COMMENTS = 10_000;
const CHANGE_LIMIT = 100;
const TOTAL_CHANGES = 10_000;
const TEXT_LIMIT = 5000;
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const identity = value => typeof value === 'string' && value.length > 0 && value.length <= 2000;
const deleted = row => finite(row.deletedAt);
const actions = ['tasks/comments/add', 'tasks/comments/update', 'tasks/comments/delete', 'tasks/comments/restore'];

// Capture membership only when a record is written. Older comments/changes do
// not carry enough evidence to recover their project after a task is moved.
function projectSnapshot(task) {
  if (!task || !own(task, 'projectId') || !(task.projectId === null || identity(task.projectId))) return undefined;
  return { id: task.projectId, name: typeof task.projectName === 'string' ? task.projectName.slice(0, 100) : '收集箱' };
}
function savedProject(row) {
  const snapshot = row?.projectSnapshot;
  return snapshot && (snapshot.id === null || identity(snapshot.id)) && typeof snapshot.name === 'string'
    ? { projectSnapshot: { id: snapshot.id, name: snapshot.name.slice(0, 100) } } : {};
}

function fail(message, status = 400, helpers = {}) {
  if (helpers.ClientError) throw new helpers.ClientError(message, status);
  const error = new Error(message); error.status = status; throw error;
}
function validText(value) { return typeof value === 'string' && value.length <= TEXT_LIMIT; }
function commentText(value, helpers) {
  if (!validText(value) || !value.trim()) fail('评论请填写 1–5000 个字符。', 400, helpers);
  return value.trim();
}
function taskFor(state, taskId, helpers) {
  const task = (state.tasks || []).find(item => item.id === taskId && item.source === 'manual');
  if (!task) fail('任务不存在。', 404, helpers);
  if (finite(task.deletedAt)) fail('请先恢复任务，再补充或恢复记录。', 409, helpers);
  return task;
}
function checkCapacity(comments, taskId, adding, helpers) {
  if (adding && comments.length >= TOTAL_COMMENTS)
    fail('评论记录已达到 10000 条（含已删除记录），请先导出保存。', 409, helpers);
  if (comments.filter(row => row.taskId === taskId && !deleted(row)).length >= COMMENT_LIMIT)
    fail('这项任务最多保留 500 条未删除评论，请先整理已有评论。', 409, helpers);
}
function retainedChanges(rows) {
  const counts = new Map();
  const keep = new Set();
  const sorted = rows.map((row, index) => ({ row, index })).sort((a, b) => (b.row.at - a.row.at) || b.index - a.index);
  for (const { row, index } of sorted) {
    if (keep.size >= TOTAL_CHANGES) break;
    const count = counts.get(row.taskId) || 0;
    if (count >= CHANGE_LIMIT) continue;
    keep.add(index); counts.set(row.taskId, count + 1);
  }
  return rows.filter((_, index) => keep.has(index));
}

export function normalizeTaskRecords(state) {
  if (!Array.isArray(state.taskComments)) state.taskComments = [];
  if (!Array.isArray(state.taskChanges)) state.taskChanges = [];
  return state;
}

export function applyTaskRecordAction(state, action, data, now, id, helpers = {}) {
  if (!actions.includes(action)) return false;
  if (!data || typeof data !== 'object' || Array.isArray(data) || !finite(now)) fail('评论请求无效。', 400, helpers);
  const allowed = action === 'tasks/comments/add' ? ['taskId', 'text']
    : action === 'tasks/comments/update' ? ['commentId', 'text'] : ['commentId'];
  if (Object.keys(data).some(key => ![...allowed, 'requestId', 'expectedRevision'].includes(key)))
    fail('评论请求包含不可修改的字段。', 400, helpers);
  const comments = state.taskComments || [];
  if (action === 'tasks/comments/add') {
    const task = taskFor(state, data.taskId, helpers);
    const text = commentText(data.text, helpers);
    if (!identity(id)) fail('评论标识无效，请刷新后重试。', 400, helpers);
    const existing = comments.find(row => row.id === id);
    if (existing) {
      if (existing.taskId === data.taskId && existing.source === 'local' && existing.text === text) return true;
      fail('评论标识重复，请刷新后重试。', 409, helpers);
    }
    checkCapacity(comments, data.taskId, true, helpers);
    const snapshot = projectSnapshot(task);
    state.taskComments = [...comments, { id, taskId: data.taskId, text, createdAt: now, source: 'local',
      ...(snapshot ? { projectSnapshot: snapshot } : {}) }];
    state.taskChanges ||= [];
    return true;
  }
  const comment = comments.find(row => row.id === data.commentId);
  if (!comment) fail('评论不存在。', 404, helpers);
  if (comment.source !== 'local') fail('这条记录仅供查看，无法修改。', 409, helpers);
  const task = taskFor(state, comment.taskId, helpers);
  const at = Math.max(now, comment.createdAt);
  if (action === 'tasks/comments/update') {
    if (deleted(comment)) fail('请先恢复这条评论，再修改内容。', 409, helpers);
    const text = commentText(data.text, helpers);
    if (text !== comment.text) {
      comment.text = text; comment.updatedAt = at;
      const snapshot = projectSnapshot(task);
      if (snapshot) comment.projectSnapshot = snapshot;
      else delete comment.projectSnapshot;
    }
  } else if (action === 'tasks/comments/delete') {
    if (!deleted(comment)) comment.deletedAt = at;
  } else if (deleted(comment)) {
    checkCapacity(comments, comment.taskId, false, helpers);
    delete comment.deletedAt;
  }
  return true;
}

function validDate(value) {
  if (value === null) return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return finite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
function scheduleValue(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { plannedDate = null, dailyOverrideDate = null, dueTime = null } = value;
  if (!validDate(plannedDate) || !validDate(dailyOverrideDate)
    || !(dueTime === null || typeof dueTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(dueTime))) return null;
  return { plannedDate, dailyOverrideDate, dueTime };
}
function changeValue(kind, value) {
  return kind === 'notes' ? validText(value) ? value : undefined : kind === 'reschedule' ? scheduleValue(value) ?? undefined : undefined;
}

export function recordTaskChange(state, { id, taskId, kind, at, before, after } = {}) {
  if (!identity(id) || !identity(taskId) || !finite(at) || !['notes', 'reschedule'].includes(kind)) fail('任务记录无效。');
  const previous = changeValue(kind, before), next = changeValue(kind, after);
  if (previous === undefined || next === undefined) fail('任务记录内容无效。');
  if (JSON.stringify(previous) === JSON.stringify(next)) return false;
  const changes = state.taskChanges || [];
  const existing = changes.find(row => row.id === id);
  if (existing) {
    if (existing.taskId === taskId && existing.kind === kind && JSON.stringify(existing.before) === JSON.stringify(previous)
      && JSON.stringify(existing.after) === JSON.stringify(next)) return false;
    fail('任务记录标识重复。', 409);
  }
  const snapshot = projectSnapshot((state.tasks || []).find(task => task.id === taskId));
  state.taskChanges = retainedChanges([...changes, { id, taskId, kind, at, before: previous, after: next,
    ...(snapshot ? { projectSnapshot: snapshot } : {}) }]);
  state.taskComments ||= [];
  return true;
}

function attachmentReference(value) {
  if(!value || !/^[a-f0-9]{64}$/.test(value.id||'') || typeof value.name!=='string' || value.name.length>200 || !Number.isSafeInteger(value.size) || value.size<0 || value.size>10000000)return null;
  return {id:value.id,name:value.name,size:value.size,contentType:typeof value.contentType==='string'?value.contentType.slice(0,200):'application/octet-stream'};
}
function linkPreviewReference(value) {
  if(!value||typeof value.url!=='string'||value.url.length>10000)return null;
  let url;try{url=new URL(value.url);}catch{return null;}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return null;
  return {url:url.href,title:typeof value.title==='string'?value.title.slice(0,500):'',description:typeof value.description==='string'?value.description.slice(0,1000):''};
}
function publicComment(row) {
  if (!identity(row?.id) || !identity(row.taskId) || !validText(row.text) || !finite(row.createdAt)
    || row.source !== 'local') return null;
  return { id: row.id, taskId: row.taskId, text: row.text, createdAt: row.createdAt, source: row.source,
    ...savedProject(row),
    ...(finite(row.updatedAt) ? { updatedAt: row.updatedAt } : {}), ...(finite(row.deletedAt) ? { deletedAt: row.deletedAt } : {}),
    ...(attachmentReference(row.attachment) ? { attachment: attachmentReference(row.attachment) } : {}), ...(linkPreviewReference(row.linkPreview)?{linkPreview:linkPreviewReference(row.linkPreview)}:{}) };
}
export function publicTaskRecords(state) {
  return { taskComments: (state.taskComments || []).map(publicComment).filter(Boolean),
    taskChanges: (state.taskChanges || []).flatMap(row => {
      if (!identity(row?.id) || !identity(row.taskId) || !finite(row.at)) return [];
      const before = changeValue(row.kind, row.before), after = changeValue(row.kind, row.after);
      return before === undefined || after === undefined ? [] : [{ id: row.id, taskId: row.taskId, kind: row.kind, at: row.at, before, after, ...savedProject(row) }];
    }) };
}
