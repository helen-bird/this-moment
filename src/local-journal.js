// Static build only. An IndexedDB read/write transaction serializes changes
// across tabs, including the check-in and the end of its active timer.
import { initialState, normalizeState, publicState, applyAction, ClientError } from './core.js';
import { migrateProjectBudgets } from './project-budgets.js';
import { buildAnalytics } from './insights.js';
import { createBackup } from './local-backup.js';

const actions = new Set([
  'tasks', 'tasks/update', 'tasks/delete', 'tasks/restore', 'tasks/reopen', 'tasks/reschedule',
  'tasks/reschedule/undo', 'tasks/comments/add', 'tasks/comments/update', 'tasks/comments/delete',
  'tasks/comments/restore', 'projects', 'projects/update', 'settings', 'day-plan', 'start', 'stop',
  'sessions/add', 'sessions/update', 'checkin'
]);

function openDatabase(name, disconnect) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('records');
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      request.onsuccess = () => request.result.close();
      reject(new Error('blocked'));
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); disconnect(); };
      db.onclose = disconnect;
      resolve(db);
    };
  });
}

export function localJournal(name) {
  let epoch, connection;
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null;
  // Epochs separate drafts and pending writes before/after a restore. A stale
  // tab may never replay an old request into a different set of records.
  async function transaction(change, write = false) {
    const disconnect = () => { connection = undefined; };
    connection ??= openDatabase(name, disconnect).catch(error => { disconnect(); throw error; });
    const db = await connection;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('records', write ? 'readwrite' : 'readonly');
      const store = tx.objectStore('records');
      const load = store.get('current');
      let result, failure, scope, changed = false;
      tx.onabort = () => reject(failure || tx.error || new Error('aborted'));
      tx.oncomplete = () => {
        epoch = scope;
        if (changed) channel?.postMessage(scope);
        resolve(result);
      };
      load.onsuccess = () => {
        try {
          const now = Date.now();
          const record = load.result || { epoch: crypto.randomUUID(), journal: initialState() };
          if (epoch && epoch !== record.epoch)
            throw new ClientError('本机记录已在其他页面恢复，请重新加载。', 409);
          const journal = normalizeState(record.journal, now);
          migrateProjectBudgets(journal, now);
          const revision = journal.revision;
          result = change(record, now, store);
          scope = record.epoch;
          changed = revision !== record.journal.revision;
          if (write && (changed || !load.result)) store.put(record, 'current');
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
  }

  async function request(path, body) {
    if (path === '/api/state') return transaction(({ journal, hasPrevious }, now) => ({
      ...publicState(journal, now, null), hasPrevious: !!hasPrevious
    }), !epoch);
    if (path === '/api/export') return createBackup(await transaction(({ journal }) => journal));
    const [route, query] = path.split('?');
    if (route === '/api/analytics' || route === '/api/reviews') {
      const params = new URLSearchParams(query);
      const kind = params.get('kind') || 'day', date = params.get('date') || undefined;
      const journal = await transaction(({ journal }) => journal);
      const stats = buildAnalytics(journal, { kind, date }, Date.now());
      return route === '/api/analytics' ? stats : {
        kind, date: stats.date, status: 'statistics', asOf: stats.asOf, analytics: stats, report: null
      };
    }
    const action = route === '/api/tasks/complete' ? 'checkin' : route.slice('/api/'.length);
    if (!route.startsWith('/api/') || !actions.has(action) || !body)
      throw new ClientError('本机版不支持此操作。', 400);
    return transaction(({ journal }, now) => {
      applyAction(journal, action, body, now, action === 'projects' ? body.requestId : undefined);
      const result = publicState(journal, now, null);
      const taskId = journal.requests[body.requestId]?.result?.taskId;
      if (taskId) result.requestResult = { requestId: body.requestId, taskId };
      return result;
    }, true);
  }

  async function previous() {
    const request = await transaction((record, now, store) => store.get('previous'));
    return request.result;
  }

  function restore(replacement, expectedRevision) {
    return transaction((record, now, store) => {
      if (record.journal.revision !== expectedRevision || record.journal.activeSessionId)
        throw new ClientError('记录已变化，请核对后重新选择备份。', 409);
      // A browser download can be cancelled after the link was clicked. Keep
      // one local recovery point, committed atomically with its replacement.
      // A separate key avoids reading the snapshot on every timer operation.
      store.put({ journal: record.journal, savedAt: now }, 'previous');
      record.hasPrevious = true;
      record.journal = { ...replacement, revision: expectedRevision + 1 };
      record.epoch = crypto.randomUUID();
    }, true);
  }
  return {
    request, restore, previous,
    get scope() { return epoch; },
    listen(fn) { channel?.addEventListener('message', event => fn(event.data === epoch)); }
  };
}
