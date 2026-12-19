import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { initialState } from '../src/core.js';
import { createBackup, readBackup } from '../src/local-backup.js';

const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const local = readFileSync(new URL('../src/local-entry.js', import.meta.url), 'utf8');
const download = app.slice(app.indexOf('async function exportData()'), app.indexOf('  ensureConnectionUI();'));
const controls = local.slice(local.indexOf("const file = $('local-file')"), local.indexOf('\n}\n\nglobalThis.ThisMomentLocal'));

async function harness() {
  const backup = await createBackup(initialState());
  const state = { tasks: [{ id: 'new' }], revision: 3 };
  const nodes = new Map(), restores = [], downloads = [];
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { showModal() { this.open = true; } });
    return nodes.get(id);
  };
  const ctx = vm.createContext({
    $, readBackup, current: () => state, locked: () => false, feedback() {}, location: { reload() {} },
    say: (_, en) => en, t: message => message, ThisMomentLocal: {}, localDate: () => '2026-12-01',
    journal: { restore: (...args) => restores.push(args) }, Blob, setTimeout() {},
    URL: { createObjectURL: () => 'blob:backup' }, document: { body: { append() {} },
      createElement: () => ({ click() { downloads.push(this.href); }, remove() {} }) }
  });
  vm.runInContext(download + '\n' + controls, ctx);
  $('local-file').files = [{ text: async () => JSON.stringify(backup) }];
  await $('local-file').onchange();
  assert.equal($('local-restore').open, true);
  return { $, ctx, restores, downloads, backup };
}

test('a slow download blocks replacement, and a failed one requires a successful retry', async () => {
  const { $, ctx, restores, downloads, backup } = await harness();
  const pending = Promise.withResolvers();
  ctx.api = () => pending.promise;
  const exporting = $('local-keep').onclick();
  assert.equal($('local-confirm').disabled, true);
  await $('local-confirm').onclick();
  assert.equal(restores.length, 0);
  pending.reject(new Error('read failed'));
  await exporting;
  assert.match($('local-download').textContent, /failed/);
  assert.equal($('local-confirm').disabled, true);
  await $('local-confirm').onclick();
  assert.equal(restores.length, 0);
  ctx.api = async () => backup;
  await $('local-keep').onclick();
  assert.equal(downloads.length, 1);
  assert.equal($('local-confirm').disabled, false);
  assert.match($('local-download').textContent, /Check that/);
  await $('local-confirm').onclick();
  assert.equal(restores.length, 1);
  assert.equal(restores[0][1], 3);
});
