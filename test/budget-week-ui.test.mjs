import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const code = source.slice(source.indexOf('  function budgetWeekSeconds('), source.indexOf('  function renderCategoryProgress('));
const at = date => Date.parse(date + '+08:00');
const now = at('2026-11-12T12:00:00');
function sum(sessions, extras = {}, target = {kind:'category', id:'reading'}, timestamp = now) {
  const state = { sessions, settings:{weekStart:1}, categories:[], ...extras };
  const context = vm.createContext({ ...browserHelpers,  state, DAY:86400000, now:()=>now,
    localDate:(stamp=now)=>new Date(stamp+28800000).toISOString().slice(0,10),
    categoryFor:id=>state.categories.find(row=>row.id===id) });
  vm.runInContext(code,context);
  return context.budgetWeekSeconds(target,timestamp);
}
const row = (id,start,end,categoryId='reading',taskId='task') => ({id,start:at(start),end:end ? at(end):null,categoryId,taskId});
test('weekly accumulation clips to the configured week and excludes future time',()=>{
  const rows=[row('edge','2026-11-08T23:50:00','2026-11-09T00:10:00'),
    row('today','2026-11-12T11:50:00',null),row('future','2026-11-12T13:00:00','2026-11-12T14:00:00'),
    row('different','2026-11-10T10:00:00','2026-11-10T11:00:00','other')];
  assert.equal(sum(rows),1200);
  assert.equal(sum(rows,{settings:{weekStart:7}}),1800);
});
test('yesterday remains visible tomorrow, without reassigning earlier task time',()=>{
  const rows=[row('yesterday','2026-11-11T10:00:00','2026-11-11T10:20:00'),
    row('old-membership','2026-11-10T10:00:00','2026-11-10T10:30:00','other')];
  assert.equal(sum(rows),1200);
  assert.equal(sum(rows,{},undefined,at('2026-11-13T12:00:00')),1200);
  assert.equal(sum(rows,{}, {kind:'task',id:'task'}),3000);
});
test('migration carryover is limited to its original day, counted once',()=>{
  const carryover = {taskId:'task',before:at('2026-11-11T12:00:00')};
  const rows=[row('old','2026-11-10T10:00:00','2026-11-10T11:00:00','other'),
    row('carry','2026-11-11T11:40:00','2026-11-11T12:20:00','other'),
    row('new','2026-11-11T12:20:00','2026-11-11T12:30:00')];
  rows.push({...rows[2]});
  assert.equal(sum(rows,{categories:[{id:'reading',carryover}]}),1800);
});
