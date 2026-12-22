'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const app=fs.readFileSync('app-4.js','utf8');
const source=app.slice(app.indexOf('function broadsheetRows('),app.indexOf('function broadsheetAction('));

for(const count of [3,35,120])test(`broadsheet keeps all ${count} learners in one table`,()=>{
  const context={escapeHtml:value=>String(value),ordinal:n=>String(n)};
  vm.createContext(context);vm.runInContext(source,context);
  const subjects=Array.from({length:12},(_,index)=>({id:`subject${index}`,name:`Subject ${index}`}));
  const results=Array.from({length:count},(_,index)=>({student:{id:`learner${index}`,name:`Learner ${index}`,admissionId:`ID${index}`},entries:[],avg:0,aggregate:null}));
  const html=context.broadsheetHtml({schoolName:'School',classInfo:{name:'Class 6'},term:'Term 1',year:'2026/2027',scheme:'SBA',subjects,results});
  assert.equal((html.match(/<table\b/g)||[]).length,1);
  assert.equal((html.match(/<thead\b/g)||[]).length,1);
  assert.equal((html.match(/<tbody\b/g)||[]).length,1);
  assert.equal((html.match(/<tr>/g)||[]).length,count+1);
  for(let index=0;index<count;index++)assert.match(html,new RegExp(`Learner ${index}(?:<|\\b)`));
  assert.match(html,/Class 6 · Term 1 · 2026\/2027/);
  const printHtml=context.broadsheetHtml({schoolName:'School',classInfo:{name:'Class 6'},term:'Term 1',year:'2026/2027',scheme:'SBA',subjects,results},true);
  assert.equal((printHtml.match(/<tr>/g)||[]).length,count+1);
  assert.match(printHtml,/<thead><tr>/);
  assert.match(printHtml,/Missing/);
  assert.doesNotMatch(printHtml,/broadsheet-scroll|scroll sideways|tabindex=/);
});

test('long broadsheet names and subjects remain in the dedicated print table',()=>{
  const escapeHtml=value=>String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;');
  const context={escapeHtml,ordinal:n=>String(n)};
  vm.createContext(context);vm.runInContext(source,context);
  const subject={id:'s',name:'Very Long & Detailed Learning Area'};
  const result={student:{name:'A Learner With A Very Long & Detailed Name',admissionId:'ABC'},entries:[{subject,total:82.5,grade:1}],avg:82.5,aggregate:1,position:1};
  const html=context.broadsheetHtml({schoolName:'School',classInfo:{name:'Class'},term:'Term 1',year:'2026',scheme:'SBA',subjects:[subject],results:[result]},true);
  assert.match(html,/Very Long &amp; Detailed Learning Area/);
  assert.match(html,/A Learner With A Very Long &amp; Detailed Name/);
  assert.match(html,/82\.5/);
  assert.match(html,/Grade 1/);
  assert.match(html,/1\/1/);
});
