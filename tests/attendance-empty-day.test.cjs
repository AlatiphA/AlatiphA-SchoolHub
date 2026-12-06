const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const app=fs.readFileSync('app-4.js','utf8');
const recordsCode=app.slice(app.indexOf('function attendanceRecordHasMarks('),app.indexOf('function attendanceSummary('))
  +app.slice(app.indexOf('function teacherAttendanceRecordsForTerm('),app.indexOf('function isTeacherStaffRecord('));
const buttonCode=app.slice(app.indexOf('function attendanceMarkCorrections('),app.indexOf('function renderAttendanceForm('));

test('blank student and teacher days do not count as recorded attendance',()=>{
  const data={pupil:{'c1__Term 1__2026/2027__2026-12-01':{entries:{}},'c1__Term 1__2026/2027__2026-12-02':{entries:{s1:'P'}}},teacher:{'Term 1__2026/2027__2026-12-01':{entries:{}},'Term 1__2026/2027__2026-12-02':{entries:{t1:'E'}}}};
  const context={DB:{get:key=>data[key]},KEYS:{attendance:'pupil',teacherAttendance:'teacher'}};
  vm.createContext(context);vm.runInContext(recordsCode,context);
  assert.equal(context.attendanceRecordsForTerm('c1','Term 1','2026/2027').length,1);
  assert.equal(context.teacherAttendanceRecordsForTerm('Term 1','2026/2027').length,1);
  assert.equal(context.attendanceRecordHasMarks({entries:{s1:''}}),false);
});

test('save remains unavailable on a new blank day and becomes a clear action for a saved day',()=>{
  const key='c1__Term 1__2026/2027__2026-12-02';
  const selects=[{value:'',dataset:{student:'s1'}},{value:'',dataset:{student:'s2'}}];
  const wrap={querySelectorAll:()=>selects};
  const button={disabled:false,textContent:''},hint={hidden:true,textContent:''};
  const nodes={attendanceFormWrap:wrap,saveAttendanceBtn:button,attendanceSaveHint:hint,attendanceDate:{value:'2026-12-02'},attendanceClassSelect:{value:'c1'}};
  const data={settings:{currentTerm:'Term 1',currentYear:'2026/2027'},pupil:{}};
  const context={DB:{get:(name)=>data[name]},KEYS:{settings:'settings',attendance:'pupil',teacherAttendance:'teacher'},document:{getElementById:id=>nodes[id]},attendanceKey:()=>key,teacherAttendanceKey:()=>'',String};
  vm.createContext(context);vm.runInContext(recordsCode+buttonCode,context);
  context.refreshAttendanceSaveState();
  assert.equal(button.disabled,true);
  assert.match(hint.textContent,/Mark at least one student/);
  selects[0].value='P';context.refreshAttendanceSaveState();
  assert.equal(button.disabled,false);
  assert.equal(button.textContent,'Save Student Attendance');
  selects[0].value='';data.pupil[key]={entries:{s1:'P'}};context.refreshAttendanceSaveState();
  assert.equal(button.disabled,false);
  assert.equal(button.textContent,'Clear Saved Student Attendance');
});

test('teacher attendance uses the same blank-day and clear-day rules',()=>{
  const key='Term 1__2026/2027__2026-12-02';
  const selects=[{value:'',dataset:{staff:'t1'}}];
  const button={disabled:false,textContent:''},hint={hidden:true,textContent:''};
  const nodes={teacherAttendanceFormWrap:{querySelectorAll:()=>selects},saveTeacherAttendanceBtn:button,teacherAttendanceSaveHint:hint,teacherAttendanceDate:{value:'2026-12-02'}};
  const data={settings:{currentTerm:'Term 1',currentYear:'2026/2027'},teacher:{}};
  const context={DB:{get:name=>data[name]},KEYS:{settings:'settings',attendance:'pupil',teacherAttendance:'teacher'},document:{getElementById:id=>nodes[id]},attendanceKey:()=>'',teacherAttendanceKey:()=>key,String};
  vm.createContext(context);vm.runInContext(recordsCode+buttonCode,context);
  context.refreshAttendanceSaveState(true);
  assert.equal(button.disabled,true);
  selects[0].value='E';context.refreshAttendanceSaveState(true);
  assert.equal(button.disabled,false);
  selects[0].value='';data.teacher[key]={entries:{t1:'E'}};context.refreshAttendanceSaveState(true);
  assert.equal(button.textContent,'Clear Saved Teacher Attendance');
});

test('non-teaching marks stay in their own dates and do not alter teacher attendance',()=>{
  const teacher='Term 1__2026/2027__2026-12-02';
  const nonTeaching='nonTeaching__'+teacher;
  const data={teacher:{[teacher]:{entries:{t1:'P'}},[nonTeaching]:{entries:{c1:'A'}}}};
  const context={DB:{get:key=>data[key]},KEYS:{teacherAttendance:'teacher'}};
  vm.createContext(context);vm.runInContext(recordsCode,context);
  assert.equal(context.teacherAttendanceRecordsForTerm('Term 1','2026/2027').length,1);
  assert.equal(context.nonTeachingAttendanceRecordsForTerm('Term 1','2026/2027').length,1);
  assert.equal(context.teacherAttendanceRecordsForTerm('Term 1','2026/2027')[0].record.entries.c1,undefined);
  assert.equal(context.nonTeachingAttendanceRecordsForTerm('Term 1','2026/2027')[0].record.entries.t1,undefined);
});

test('non-teaching attendance cannot save a blank day',()=>{
  const key='nonTeaching__Term 1__2026/2027__2026-12-02';
  const selects=[{value:'',dataset:{staff:'c1'}}];
  const button={disabled:false,textContent:''},hint={hidden:true,textContent:''};
  const nodes={nonTeachingAttendanceFormWrap:{querySelectorAll:()=>selects},saveNonTeachingAttendanceBtn:button,nonTeachingAttendanceSaveHint:hint,nonTeachingAttendanceDate:{value:'2026-12-02'}};
  const data={settings:{currentTerm:'Term 1',currentYear:'2026/2027'},teacher:{}};
  const context={DB:{get:name=>data[name]},KEYS:{settings:'settings',teacherAttendance:'teacher'},document:{getElementById:id=>nodes[id]},teacherAttendanceKey:()=>key.slice('nonTeaching__'.length),nonTeachingAttendanceKey:()=>key,String};
  vm.createContext(context);vm.runInContext(recordsCode+buttonCode,context);
  context.refreshAttendanceSaveState('nonTeaching');
  assert.equal(button.disabled,true);
  selects[0].value='P';context.refreshAttendanceSaveState('nonTeaching');
  assert.equal(button.disabled,false);
  assert.equal(button.textContent,'Save Non-teaching Staff Attendance');
  selects[0].value='';data.teacher[key]={entries:{c1:'P'}};context.refreshAttendanceSaveState('nonTeaching');
  assert.equal(button.textContent,'Clear Saved Non-teaching Staff Attendance');
});
