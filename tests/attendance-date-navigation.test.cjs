'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const src=fs.readFileSync('app-4.js','utf8');
const names=['termYearKey','getTermDates','parseDateOnly','dateOnlyString','addDaysDateOnly','isWeekdayDate','schoolCalendarRecordsForTerm','calendarRecord','attendanceDayType','attendanceOpenDates','attendanceNearestOpenDate','attendanceSelectedOpenDate','shiftAttendanceDate'];
const fn=name=>{const start=src.indexOf('function '+name+'('),end=src.indexOf('\nfunction ',start+1);return src.slice(start,end);};

function fixture(){
  const settings={currentTerm:'Term 1',currentYear:'2026/2027',termDates:{'Term 1__2026/2027':{start:'2026-09-07',end:'2026-09-18'}}};
  const calendar={'Term 1__2026/2027__2026-09-09':{type:'holiday'},'Term 1__2026/2027__2026-09-10':{type:'midterm'},'Term 1__2026/2027__2026-09-11':{type:'strike'}};
  const inputs=Object.fromEntries(['attendanceDate','teacherAttendanceDate','nonTeachingAttendanceDate','absenceFollowUpDate'].map(id=>[id,{value:'',removeAttribute(){}}]));
  const ctx={KEYS:{settings:'settings',schoolCalendar:'schoolCalendar'},DB:{get:(key)=>key==='settings'?settings:calendar},attendanceDateToday:()=> '2026-09-19',document:{getElementById:id=>inputs[id]}};
  vm.createContext(ctx);
  for(const name of names)vm.runInContext(fn(name),ctx);
  return {ctx,settings,calendar,inputs};
}

test('all four attendance navigators use the same active-term open dates',()=>{
  const {ctx,inputs}=fixture();
  for(const id of Object.keys(inputs)){
    let rendered=0;
    assert.equal(ctx.attendanceSelectedOpenDate(inputs[id]),'2026-09-18');
    ctx.shiftAttendanceDate(id,-1,()=>rendered++);
    assert.equal(inputs[id].value,'2026-09-17');
    ctx.shiftAttendanceDate(id,1,()=>rendered++);
    assert.equal(inputs[id].value,'2026-09-18');
    ctx.shiftAttendanceDate(id,1,()=>rendered++);
    assert.equal(inputs[id].value,'2026-09-18');
    assert.equal(rendered,2);
    inputs[id].value='2026-08-31';
    assert.equal(ctx.attendanceSelectedOpenDate(inputs[id]),'2026-09-07');
    inputs[id].value='2026-09-09';
    assert.equal(ctx.attendanceSelectedOpenDate(inputs[id]),'2026-09-08');
  }
});

test('closed whole term gives no date and disables attendance entry',()=>{
  const {ctx,calendar,inputs}=fixture();
  for(let day=7;day<=18;day++)calendar[`Term 1__2026/2027__2026-09-${String(day).padStart(2,'0')}`]={type:'holiday'};
  for(const input of Object.values(inputs)){
    assert.equal(ctx.attendanceSelectedOpenDate(input),'');
    assert.equal(input.value,'');
  }
});

test('Support Staff term figures exclude future marks from through-today totals',()=>{
  const ctx={KEYS:{staff:'staff'},DB:{get:()=>[{id:'support',role:'Cashier'}]},isNonTeachingStaffRecord:()=>true,
    nonTeachingAttendanceRecordsForTerm:()=>[
      {date:'2026-09-18',record:{entries:{support:'P'}}},
      {date:'2026-09-21',record:{entries:{support:'A'}}}
    ],attendanceDateToday:()=> '2026-09-18',attendanceDayType:()=> 'open'};
  vm.createContext(ctx);vm.runInContext(fn('nonTeachingAttendanceSummary'),ctx);
  const totals=ctx.nonTeachingAttendanceSummary('Term 1','2026/2027').summary.support;
  assert.equal(totals.present,1);
  assert.equal(totals.absent,0);
  assert.equal(totals.recorded,1);
});
