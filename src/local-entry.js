// This entry is bundled only for the standalone static site.
import { localJournal } from './local-journal.js';
import { readBackup } from './local-backup.js';
import { ClientError } from './core.js';

const $ = id => document.getElementById(id);
const locale = globalThis.ThisMomentI18n;
const say = (zh, en) => locale.getLanguage() === 'en' ? en : zh;
const scope = new URL('./', location.href).pathname;
const journal = localJournal('this-moment:local:' + scope);
let offlineStatus = 'preparing';

function reportError(error) {
  if (error instanceof ClientError) return Object.assign(error, { kind: 'local', definitive: true, message: locale.t(error.message) });
  const message = error?.name === 'QuotaExceededError'
    ? say('本机空间不足，操作未保存。请先导出备份，再释放空间。', 'Storage is full. This change was not saved. Export a backup before freeing space.')
    : say('无法使用本机存储。请允许浏览器保存网站数据，再重新加载。', 'Cannot access local storage. Allow site data in this browser, then reload.');
  return Object.assign(new Error(message), { status: 400, kind: 'local', definitive: true });
}

async function registerOffline() {
  const registration = await navigator.serviceWorker.register('./sw.js', { scope: './', updateViaCache: 'none' });
  if (!registration.active && registration.installing) {
    const worker = registration.installing;
    await new Promise((resolve, reject) => {
      const check = () => {
        if (worker.state === 'redundant') reject(new Error('Offline installation failed'));
        if (worker.state === 'activated') resolve();
      };
      worker.addEventListener('statechange', check);
      check();
    });
  }
  return registration;
}

// An active registration can outlive some or all of its cached files.
function verifyFiles(worker) {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    const finish = ready => {
      clearTimeout(timeout);
      port1.close();
      resolve(ready);
    };
    const timeout = setTimeout(() => finish(false), 15000);
    port1.onmessage = event => finish(event.data === true);
    try {
      worker.postMessage({
        type: 'check-local-files', revision: document.documentElement.dataset.localRevision,
        repair: navigator.onLine !== false
      }, [port2]);
    } catch { finish(false); }
  });
}

function prepareOffline() {
  if (document.documentElement.dataset.portable === 'true') {
    offlineStatus = 'portable';
    showOfflineStatus();
    return;
  }
  let registration, attempt = 0;
  async function check() {
    const id = ++attempt;
    offlineStatus = 'preparing';
    showOfflineStatus();
    let ready = false;
    try {
      registration ??= registerOffline();
      const { active } = await registration;
      if (active) ready = await verifyFiles(active);
      else registration = null;
    } catch { registration = null; }
    if (id !== attempt) return;
    offlineStatus = ready ? 'ready' : 'failed';
    showOfflineStatus();
  }
  window.addEventListener('online', check);
  window.addEventListener('offline', check);
  window.addEventListener('pageshow', event => { if (event.persisted) void check(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void check(); });
  const settings = $('panel-settings');
  new MutationObserver(() => { if (!settings.hidden) void check(); })
    .observe(settings, { attributes: true, attributeFilter: ['hidden'] });
  return check();
}
function showOfflineStatus() {
  if (!$('local-status')) return;
  $('local-status').textContent = offlineStatus === 'ready' ? say('可离线使用', 'Ready offline')
    : offlineStatus === 'portable' ? say('这是独立网页文件。移动文件或更换浏览器前请先备份。', 'This is a standalone file. Back up before moving it or switching browsers.')
    : offlineStatus === 'failed' ? say('离线资源未就绪。联网后关闭所有此刻页面再重开。', 'Offline files aren’t ready. Reconnect, close all This Moment tabs and reopen.')
    : say('正在准备离线使用…', 'Preparing for offline use…');
}

function mount({ current, locked, refresh, feedback, exportData, isIOS, isStandalone }) {
  $('notification-settings-details').parentElement.hidden = true;
  $('sign-out').hidden = true;
  for (const node of document.querySelectorAll('label[for="edit-reminder"], #edit-reminder, #edit-reminder-note')) node.hidden = true;
  const group = $('export-data').parentElement;
  group.classList.add('local-backups');
  group.insertAdjacentHTML('afterbegin', '<div class="local-info"><h2 id="local-title"></h2><p id="local-copy"></p><p id="local-status" role="status"></p></div>');
  group.insertAdjacentHTML('beforeend', `
    <button id="local-import" class="settings-link" type="button"><span></span><span aria-hidden="true">›</span></button>
    <button id="local-previous" class="settings-link" type="button" hidden><span></span><span aria-hidden="true">›</span></button>
    <input id="local-file" type="file" accept=".json,application/json" hidden>`);
  $('today-first-project').insertAdjacentHTML('beforeend', `
    <div id="local-welcome"><p id="local-privacy"></p><p id="local-install" hidden></p>
    <button id="local-open-file" class="text-button" type="button"></button></div>`);
  document.body.insertAdjacentHTML('beforeend', `
    <dialog class="editor-dialog" id="local-restore" aria-labelledby="local-restore-title">
      <h2 id="local-restore-title"></h2>
      <p id="local-summary"></p><p id="local-warning"></p>
      <button class="text-button" type="button" id="local-keep"></button>
      <p id="local-download" role="status"></p>
      <form method="dialog"><button class="button secondary" id="local-cancel" autofocus></button>
      <button class="button primary" type="button" id="local-confirm"></button></form>
    </dialog>`);
  function labels() {
    const time = $('edit-time-details');
    time.dataset.pageTitle = say('安排时刻', 'Scheduled time');
    time.querySelector('summary').firstChild.nodeValue = time.dataset.pageTitle + ' ';
    $('local-title').textContent = say('本机记录', 'On this device');
    $('local-copy').textContent = say('记录只保存在当前浏览器或主屏幕应用中。换设备、清理网站数据或删除应用前，请先导出备份。',
      'Records stay in this browser or installed app. Back up before switching devices, clearing site data or removing the app.');
    $('export-data').firstChild.nodeValue = say('导出备份', 'Export backup');
    $('local-import').firstChild.textContent = $('local-open-file').textContent = say('从备份恢复', 'Restore backup');
    $('local-previous').firstChild.textContent = say('找回上次恢复前的记录', 'Recover records from before the last restore');
    $('local-privacy').textContent = say('记录只存本机，记得在设置里备份。', 'Saved on this device. Back up in Settings.');
    $('local-install').hidden = !isIOS() || isStandalone();
    $('local-install').textContent = say('在 Safari 点「分享 → 添加到主屏幕」，再从图标开始记录。',
      'On iPhone, use Safari → Share → Add to Home Screen, then start recording from the app icon.');
    showOfflineStatus();
  }
  labels();
  document.addEventListener('this-moment-language', labels);

  journal.listen(sameRecords => {
    if (!sameRecords) {
      feedback(locale.t('本机记录已在其他页面恢复，请重新加载。'), true);
      return;
    }
    if (!locked() && document.visibilityState === 'visible') void refresh();
  });
  const file = $('local-file'), dialog = $('local-restore');
  let selected = null, reading = false, restoring = false, exporting = false;
  const blocked = () => {
    if (exporting || restoring) return true;
    if (!current() || locked() || current().activeSessionId) {
      feedback(say('请先结束计时，等当前操作保存后再恢复。', 'Stop your timer and let changes finish saving before restoring.'), true);
      return true;
    }
    return false;
  };
  const choose = () => { if (!reading && !blocked()) file.click(); };
  $('local-import').onclick = $('local-open-file').onclick = choose;
  async function preview(source) {
    if (reading || dialog.open || blocked()) return;
    reading = true;
    const revision = current().revision;
    try {
      const value = source ? JSON.parse(await source.text()) : await journal.previous();
      const replacement = source ? await readBackup(value) : value.journal;
      if (blocked() || current().revision !== revision) {
        feedback(locale.t('记录已变化，请核对后重新选择备份。'), true);
        return;
      }
      $('feedback').hidden = true;
      selected = { replacement, revision };
      const { tasks, sessions, checkins, activeSessionId } = replacement;
      const date = new Date(source ? value.exportedAt : value.savedAt).toLocaleString(say('zh-CN', 'en'), { dateStyle: 'medium', timeStyle: 'short' });
      const occupied = current().tasks.length || current().projects.length || current().sessions.length || current().checkins.length;
      $('local-restore-title').textContent = source ? say('恢复这份备份？', 'Restore this backup?')
        : say('找回上次恢复前的记录？', 'Recover previous records?');
      $('local-summary').textContent = date + '\n' + say(
        `${tasks.length} 个任务 · ${sessions.length} 段计时 · ${checkins.length} 次打卡`,
        `Tasks ${tasks.length} · Sessions ${sessions.length} · Check-ins ${checkins.length}`)
        + (activeSessionId ? '\n' + say('计时将从备份中的开始时间继续。', 'The saved timer will continue from its original start time.') : '');
      $('local-warning').textContent = say('将替换全部记录和设置。可在「设置」找回当前版本，直到下次恢复。',
        'This replaces all records and settings. You can recover the current version in Settings until your next restore.');
      $('local-keep').hidden = !occupied;
      $('local-keep').textContent = say('先导出当前记录', 'Back up current records');
      $('local-download').textContent = '';
      $('local-cancel').textContent = say('取消', 'Cancel');
      $('local-confirm').disabled = false;
      $('local-confirm').textContent = occupied ? say('替换并恢复', 'Replace and restore') : say('恢复', 'Restore');
      dialog.showModal();
    } catch (error) {
      feedback(source
        ? say('请选用此刻本机版导出的完整 JSON 备份。当前记录没有改变。', 'Choose an intact This Moment local JSON backup. Your records are unchanged.')
        : reportError(error).message, true);
    } finally { reading = false; }
  }
  file.onchange = () => {
    const source = file.files?.[0];
    file.value = '';
    if (source) return preview(source);
  };
  $('local-previous').onclick = () => preview(null);
  async function download() {
    if (exporting || restoring || reading) return;
    exporting = true;
    const buttons = ['local-import', 'local-open-file', 'local-previous', 'local-keep'];
    for (const id of buttons) $(id).disabled = true;
    $('local-confirm').disabled = true;
    $('local-download').textContent = say('正在生成备份…', 'Preparing your backup…');
    let requested = false;
    try {
      requested = await exportData();
    } finally {
      exporting = false;
      for (const id of buttons) $(id).disabled = false;
      $('local-confirm').disabled = !requested;
      $('local-download').textContent = requested
        ? say('请确认备份已保存，再继续恢复。', 'Check that the backup was saved before restoring.')
        : say('导出失败，请重试。当前记录未改变。', 'Backup failed. Try again. Your records are unchanged.');
    }
  }
  $('local-keep').onclick = $('export-data').onclick = download;
  dialog.onclose = () => { selected = null; };
  dialog.oncancel = event => { if (restoring) event.preventDefault(); };
  $('local-confirm').onclick = async () => {
    if ($('local-confirm').disabled || !selected || !dialog.open) return;
    if (blocked()) { dialog.close(); return; }
    restoring = true;
    $('local-keep').disabled = $('local-cancel').disabled = $('local-confirm').disabled = true;
    try {
      await journal.restore(selected.replacement, selected.revision);
      location.reload();
    } catch (error) {
      dialog.close();
      feedback(reportError(error).message, true);
      void refresh();
    } finally {
      restoring = false;
      $('local-keep').disabled = $('local-cancel').disabled = $('local-confirm').disabled = false;
    }
  };
}

globalThis.ThisMomentLocal = Object.freeze({
  mount, prepareOffline,
  key: key => journal.scope + ':' + key,
  async request(path, body) {
    try {
      const result = await journal.request(path, body);
      if (path === '/api/state') $('local-previous').hidden = !result.hasPrevious;
      return result;
    } catch (error) { throw reportError(error); }
  }
});
