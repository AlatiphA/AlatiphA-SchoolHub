const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const app=fs.readFileSync('app-4.js','utf8');
const recordsCode=app.slice(app.indexOf('function attendanceRecordHasMarks('),app.indexOf('function attendanceSummary('))
  +app.slice(app.indexOf('function teacherAttendanceRecordsForTerm('),app.indexOf('function isTeacherStaffRecord('));
const buttonCode=app.slice(app.indexOf('function refreshAttendanceSaveState('),app.indexOf('function renderAttendanceForm('));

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
  const selects=[{value:''},{value:''}];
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
  const selects=[{value:''}];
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
