const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const app=fs.readFileSync('app-4.js','utf8');
const start=app.indexOf('async function renderAttendanceView() {');
const end=app.indexOf('function setAttendanceMode(',start);

test('staff tabs appear together while the Attendance access request is pending',async()=>{
  assert.ok(start>=0&&end>start);
  let finishAccess;
  const access=new Promise(resolve=>{finishAccess=resolve;});
  const makeButton=(mode,hidden=false)=>({dataset:{mode},classList:{hidden,toggle(name,value){if(name==='hidden')this.hidden=value;},contains(name){return name==='active'&&mode==='students';}}});
  const buttons={
    attendanceStudentOption:makeButton('students'),
    attendanceTeacherOption:makeButton('teachers',true),
    attendanceNonTeachingOption:makeButton('non-teaching',true),
    attendanceCalendarOption:makeButton('calendar'),
    attendanceSummaryOption:makeButton('summary'),
    attendanceAnalysisOption:makeButton('analysis'),
    attendanceReportsOption:makeButton('reports')
  };
  const bar={inert:false},host={children:[bar],prepend(node){this.children.unshift(node);nodes.attendancePlanNotice=node;}};
  const nodes={...buttons,'view-attendance':host};
  const modes=[];
  const context={
    document:{getElementById:id=>nodes[id]||null,createElement:()=>({}),querySelector:()=>buttons.attendanceStudentOption},
    hasSchoolBillingAccount:()=>true,reportBillingIsFree:()=>false,
    canMarkStaffAttendance:()=>true,refreshBillingAccount:()=>access,
    hasSchoolAttendanceAccess:()=>true,installAttendanceDateNavigator:()=>{},
    currentSchoolId:'school',currentUid:'head',isHeadTeacher:()=>true,
    setAttendanceMode:mode=>modes.push(mode)
  };
  vm.createContext(context);
  vm.runInContext(app.slice(start,end),context);
  const render=context.renderAttendanceView();
  assert.equal(buttons.attendanceTeacherOption.classList.hidden,false);
  assert.equal(buttons.attendanceNonTeachingOption.classList.hidden,false);
  assert.equal(bar.inert,true);
  assert.deepEqual(modes,[]);
  finishAccess();
  await render;
  assert.equal(bar.inert,false);
  assert.deepEqual(modes,['students']);
  assert.match(nodes.attendancePlanNotice.innerHTML,/access active/);
});
