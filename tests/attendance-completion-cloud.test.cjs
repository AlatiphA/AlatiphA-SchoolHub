const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync('app-4.js','utf8');
const code=source.slice(source.indexOf('function attendanceCloudProofFor('),source.indexOf('function attendanceCompletionTermSummary('));
const pupilKey='c1__Term 1__2026/2027__2026-12-07';
const teacherKey='Term 1__2026/2027__2026-12-07';
const nonTeachingKey='nonTeaching__'+teacherKey;

function fixture(){
 const records={settings:{currentTerm:'Term 1',currentYear:'2026/2027'},attendance:{[pupilKey]:{classId:'c1',entries:{p1:'P'}}},teacherAttendance:{[teacherKey]:{entries:{t1:'P'}},[nonTeachingKey]:{register:'nonTeaching',entries:{n1:'A'}}},staff:[{id:'t1',role:'Teacher'},{id:'t2',role:'Teacher'},{id:'n1',role:'Cashier'}]};
 const dirty={attendance:[],teacherAttendance:[]};
 const ctx={Map,JSON,String,attendanceCloudProof:new Map(),attendanceCloudProofScope:'',sessionGeneration:1,currentUid:'head',currentSchoolId:'school',FIREBASE_ENABLED:true,sessionDataReady:true,cloudHydrationInProgress:false,KEYS:{settings:'settings',attendance:'attendance',teacherAttendance:'teacherAttendance',staff:'staff'},syncErrors:new Map(),dirtyIdsFor:key=>dirty[key],stableSyncJson:JSON.stringify,localKeyFromCloudId:id=>id,refreshAttendanceSummaryIfVisible:()=>{},document:{getElementById:()=>null},DB:{get:key=>records[key]},getTermDates:()=>({start:'2026-10-01',end:'2026-12-18'}),parseDateOnly:s=>new Date(s+'T12:00:00Z'),isWeekdayDate:()=>true,attendanceDayType:()=> 'open',getAccessibleClasses:()=>[{id:'c1',name:'Class One'}],getAccessibleStudents:()=>[{id:'p1',classId:'c1'},{id:'p2',classId:'c1'}],isHeadTeacher:()=>true,attendanceKey:()=>pupilKey,teacherAttendanceKey:()=>teacherKey,nonTeachingAttendanceKey:()=>nonTeachingKey,isTeacherStaffRecord:st=>st.role==='Teacher',isNonTeachingStaffRecord:st=>st.role==='Cashier'};
 vm.createContext(ctx);vm.runInContext(code,ctx);
 return {ctx,records,dirty};
}

test('daily completion keeps pupil, teacher and non-teaching registers separate',()=>{
 const {ctx}=fixture(),day=ctx.attendanceCompletionForDate('Term 1','2026/2027','2026-12-07');
 assert.equal(day.student.partial,1);
 assert.equal(day.student.rows[0].marked,1);
 assert.equal(day.teacher.partial,1);
 assert.equal(day.teacher.marked,1);
 assert.equal(day.nonTeaching.full,1);
 assert.equal(day.nonTeaching.marked,1);
 assert.equal(day.student.rows[0].key,pupilKey);
 assert.equal(day.nonTeaching.key,nonTeachingKey);
});

test('cloud confirmation requires a server copy or acknowledged upload',()=>{
 const {ctx,records,dirty}=fixture(),local=records.attendance[pupilKey];
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,local,1),'unverified');
 const server={metadata:{fromCache:false,hasPendingWrites:false},forEach:fn=>fn({id:pupilKey,data:()=>({...local,updatedAt:123})})};
 ctx.rememberAttendanceCloudSnapshot('attendance',{...server,metadata:{fromCache:true}});
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,local,1),'unverified');
 ctx.rememberAttendanceCloudSnapshot('attendance',{...server,metadata:{fromCache:false,hasPendingWrites:true}});
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,local,1),'unverified');
 ctx.rememberAttendanceCloudSnapshot('attendance',server);
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,local,1),'confirmed');
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,{entries:{p1:'P'},classId:'c1'},1),'confirmed');
 dirty.attendance=[pupilKey];
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,local,1),'device');
 ctx.syncErrors.set('attendance',{message:'Upload failed'});
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,local,1),'issue');
 dirty.attendance=[];ctx.syncErrors.clear();
 records.attendance[pupilKey]={classId:'c1',entries:{p1:'A'}};
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,records.attendance[pupilKey],1),'unverified');
 ctx.rememberAttendanceCloudRecord('attendance',pupilKey,records.attendance[pupilKey]);
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,records.attendance[pupilKey],1),'confirmed');
 ctx.currentSchoolId='another-school';
 assert.equal(ctx.attendanceCloudState('attendance',pupilKey,records.attendance[pupilKey],1),'unverified');
});

test('selected-day dashboard shows each register and its separate cloud state',()=>{
 const {ctx,dirty}=fixture(),wrap={innerHTML:''},date={value:'2026-12-07',addEventListener:()=>{}};
 ctx.document.getElementById=id=>id==='attendanceSummaryWrap'?wrap:id==='attendanceSummaryDate'?date:null;
 Object.assign(ctx,{calculateTimesOpen:()=>32,attendanceNearestOpenDate:(_term,_year,date)=>date,installAttendanceDateNavigator:()=>{},attendanceReportNonTeachingRows:()=>[],averageAttendanceRatio:()=>null,attendanceCompletionTermSummary:()=>({student:{fullyRecordedDays:0,fullClassDays:0,totalClassDays:32},teacher:{fullyRecordedDays:0},nonTeaching:{fullyRecordedDays:0}}),attendanceReportOverallStudent:()=>({pupils:2,averageRatio:0}),attendanceReportOverallTeacher:()=>({teachers:2,averageRatio:0}),schoolCalendarRecordsForTerm:()=>[],attendanceSummaryClassStats:()=>({pupils:2,present:1,late:0,total:1,absent:0,averageRatio:0}),teacherAttendanceSummary:()=>({summary:{}}),attendanceRatio:()=>0,formatAttendanceRatio:()=> '0%',escapeHtml:String,attendanceCompletionBadge:state=>`[${state}]`});
 vm.runInContext(source.slice(source.indexOf('function renderAttendanceSummary('),source.indexOf('function buildAttendancePrintHost(')),ctx);
 ctx.renderAttendanceSummary();
 assert.match(wrap.innerHTML,/Daily Class Completion/);
 assert.match(wrap.innerHTML,/Daily Teacher Completion/);
 assert.match(wrap.innerHTML,/Daily Support Staff Completion/);
 assert.match(wrap.innerHTML,/Cloud not verified/);
 dirty.attendance=[pupilKey];ctx.renderAttendanceSummary();
 assert.match(wrap.innerHTML,/Saved on device/);
});
