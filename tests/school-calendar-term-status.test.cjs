'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const app=fs.readFileSync('app-4.js','utf8');
const source=app.slice(app.indexOf('function schoolCalendarTermStatus('),app.indexOf('function renderSchoolCalendarTab('));
const context={};
vm.createContext(context);
vm.runInContext(source,context);

test('calendar term status respects dates and both inclusive boundaries',()=>{
  const dates={start:'2026-10-20',end:'2026-12-17'};
  assert.equal(context.schoolCalendarTermStatus(dates,'2026-10-19'),'before-term');
  assert.equal(context.schoolCalendarTermStatus(dates,'2026-10-20'),'active-term');
  assert.equal(context.schoolCalendarTermStatus(dates,'2026-12-17'),'active-term');
  assert.equal(context.schoolCalendarTermStatus(dates,'2026-12-18'),'closed-term');
});

test('missing and reversed term dates do not claim a closed term',()=>{
  assert.equal(context.schoolCalendarTermStatus(null,'2026-12-18'),'dates-missing');
  assert.equal(context.schoolCalendarTermStatus({start:'2026-12-18',end:'2026-10-20'},'2026-12-18'),'dates-missing');
});
