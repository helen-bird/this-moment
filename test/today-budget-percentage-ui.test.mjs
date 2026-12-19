import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { browserHelpers } from './browser-helpers.mjs';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
const code=source.slice(source.indexOf('  function renderCategoryProgress('),source.indexOf('  function renderTodayEncouragement('));
test('today budget percentage keeps over-target effort visible and does not round unfinished effort to 100%',()=>{
  for(const [seconds,percent] of [[0,0],[900,50],[1799,99],[2700,150]]) {
    const nodes=new Map();
    const node=id=>{if(!nodes.has(id))nodes.set(id,{hidden:false,textContent:'',innerHTML:'',contains:()=>false});return nodes.get(id);};
    const category={id:'budget',projectId:'project',name:'Reading',quotaSeconds:1800};
    const context=vm.createContext({ ...browserHelpers, state:{categories:[category],projects:[{id:'project'}],tasks:[]},$:node,document:{activeElement:null},localDate:()=> '2026-11-13',categorySeconds:()=>seconds,categoryFor:()=>category,budgetWeekSeconds:()=>seconds,escape:String,durationText:String,quotaDuration:String,budgetCardDuration:String});
    vm.runInContext(code,context);context.renderCategoryProgress();
    const html=node('category-progress').innerHTML;
    assert.ok(html.includes(`aria-valuetext="已投入预算的${percent}%"`));
    assert.match(html,/查看Reading的今日待办/);
    assert.ok(html.includes(`stroke-dasharray="${Math.min(percent,100)} 100"`));
    assert.ok(html.includes(`value="${Math.min(seconds,1800)}"`));
  }
});
