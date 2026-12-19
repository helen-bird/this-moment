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

async function prepareOffline() {
  try {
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
    await navigator.serviceWorker.ready;
    offlineStatus = 'ready';
  } catch {
    offlineStatus = 'failed';
  }
  showOfflineStatus();
}
function showOfflineStatus() {
  if (!$('local-status')) return;
  $('local-status').textContent = offlineStatus === 'ready' ? say('可离线使用', 'Ready offline')
    : offlineStatus === 'failed' ? say('离线资源未就绪，请联网刷新', 'Reconnect and reload to enable offline use')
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
    <input id="local-file" type="file" accept=".json,application/json" hidden>`);
  $('today-first-project').insertAdjacentHTML('beforeend', `
    <div id="local-welcome"><p id="local-privacy"></p><p id="local-install" hidden></p>
    <button id="local-open-file" class="text-button" type="button"></button></div>`);
  document.body.insertAdjacentHTML('beforeend', `
    <dialog class="editor-dialog" id="local-restore" aria-labelledby="local-restore-title">
      <h2 id="local-restore-title"></h2>
      <p id="local-summary"></p><p id="local-warning"></p>
      <button class="text-button" type="button" id="local-keep"></button>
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
  let selected = null, reading = false, restoring = false;
  const blocked = () => {
    if (!current() || locked() || current().activeSessionId) {
      feedback(say('请先结束计时，等当前操作保存后再恢复。', 'Stop your timer and let changes finish saving before restoring.'), true);
      return true;
    }
    return false;
  };
  const choose = () => { if (!reading && !blocked()) file.click(); };
  $('local-import').onclick = $('local-open-file').onclick = choose;
  file.onchange = async () => {
    const source = file.files?.[0];
    file.value = '';
    if (!source || reading || blocked()) return;
    reading = true;
    const revision = current().revision;
    try {
      const value = JSON.parse(await source.text());
      const replacement = await readBackup(value);
      if (blocked() || current().revision !== revision) {
        feedback(locale.t('记录已变化，请核对后重新选择备份。'), true);
        return;
      }
      $('feedback').hidden = true;
      selected = { replacement, revision };
      const { tasks, sessions, checkins, activeSessionId } = replacement;
      const date = new Date(value.exportedAt).toLocaleString(say('zh-CN', 'en'), { dateStyle: 'medium', timeStyle: 'short' });
      const occupied = current().tasks.length || current().projects.length || current().sessions.length || current().checkins.length;
      $('local-restore-title').textContent = say('恢复这份备份？', 'Restore this backup?');
      $('local-summary').textContent = date + '\n' + say(
        `${tasks.length} 个任务 · ${sessions.length} 段计时 · ${checkins.length} 次打卡`,
        `Tasks ${tasks.length} · Sessions ${sessions.length} · Check-ins ${checkins.length}`)
        + (activeSessionId ? '\n' + say('计时将从备份中的开始时间继续。', 'The saved timer will continue from its original start time.') : '');
      $('local-warning').textContent = occupied
        ? say('将替换当前的全部记录和设置，无法撤销。建议先备份当前记录。', 'This replaces all current records and settings. Back up first. This cannot be undone.')
        : say('将恢复备份中的记录和设置。', 'Your records and settings will be restored.');
      $('local-keep').hidden = !occupied;
      $('local-keep').textContent = say('先导出当前记录', 'Back up current records');
      $('local-cancel').textContent = say('取消', 'Cancel');
      $('local-confirm').textContent = occupied ? say('替换并恢复', 'Replace and restore') : say('恢复', 'Restore');
      dialog.showModal();
    } catch {
      feedback(say('请选用此刻本机版导出的完整 JSON 备份。当前记录没有改变。', 'Choose an intact This Moment local JSON backup. Your records are unchanged.'), true);
    } finally { reading = false; }
  };
  $('local-keep').onclick = async () => {
    $('local-keep').disabled = true;
    try { await exportData(); } finally { $('local-keep').disabled = false; }
  };
  dialog.onclose = () => { selected = null; };
  dialog.oncancel = event => { if (restoring) event.preventDefault(); };
  $('local-confirm').onclick = async () => {
    if (restoring || !selected) return;
    if (blocked()) { dialog.close(); return; }
    restoring = true;
    $('local-cancel').disabled = $('local-confirm').disabled = true;
    try {
      await journal.restore(selected.replacement, selected.revision);
      location.reload();
    } catch (error) {
      dialog.close();
      feedback(reportError(error).message, true);
      void refresh();
    } finally {
      restoring = false;
      $('local-cancel').disabled = $('local-confirm').disabled = false;
    }
  };
}

globalThis.ThisMomentLocal = Object.freeze({
  mount, prepareOffline,
  key: key => journal.scope + ':' + key,
  async request(path, body) {
    try { return await journal.request(path, body); }
    catch (error) { throw reportError(error); }
  }
});
