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
});
