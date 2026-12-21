'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {activeAttendanceDate}=require('./attendance-date');

const profile={currentTerm:'Term 1',currentYear:'2026/2027',termDates:{'Term 1__2026/2027':{start:'2026-09-07',end:'2026-09-18'}}};
const status=(date,calendar,changed=profile)=>activeAttendanceDate(changed,'Term 1','2026/2027',date,calendar);

test('active term accepts both boundary weekdays and rejects dates outside them',()=>{
  assert.equal(status('2026-09-07').allowed,true);
  assert.equal(status('2026-09-18').allowed,true);
  for(const date of ['2026-09-04','2026-09-21','2026-02-30'])assert.equal(status(date).allowed,false);
  assert.equal(status('2026-09-07',null,{...profile,currentTerm:'Term 2'}).allowed,false);
  assert.equal(status('2026-09-07',null,{...profile,termDates:{}}).allowed,false);
});

test('weekends, holidays, midterm and school strike dates cannot be written',()=>{
  assert.equal(status('2026-09-12').reason,'weekend');
  for(const type of ['holiday','midterm','strike'])assert.equal(status('2026-09-08',{type}).reason,type);
  assert.equal(status('2026-09-08',{type:'event'}).allowed,true);
});
