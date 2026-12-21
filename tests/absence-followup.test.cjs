'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {register}=require('../functions/absence-followup');
class HttpsError extends Error { constructor(code,message){super(message);this.code=code;} }
function fixture(){
 const records=new Map([
  ['users/head',{schoolId:'s',role:'headteacher',status:'active',email:'head@example.com'}],
  ['users/teacher',{schoolId:'s',role:'teacher',status:'active',assignedClassIds:['c1']}],
  ['users/parent',{schoolId:'s',role:'parent',status:'active',email:'parent@example.com'}],
  ['schools/s',{profile:{currentTerm:'Term 1',currentYear:'2026/2027',termDates:{'Term 1__2026/2027':{start:'2026-09-01',end:'2026-12-18'}}}}],
  ['schools/s/students/p1',{name:'Pupil One',classId:'c1',isActive:true}],
  ['schools/s/students/p2',{name:'Pupil Two',classId:'c2',isActive:true}],
  ['schools/s/parentPortalAccess/parent',{studentIds:['p1']}],
  [`schools/s/attendance/${encodeURIComponent('c1__Term 1__2026/2027__2026-12-07')}`,{classId:'c1',entries:{p1:'A'}}],
  [`schools/s/attendance/${encodeURIComponent('c2__Term 1__2026/2027__2026-12-07')}`,{classId:'c2',entries:{p2:'P'}}]
 ]);
 let serial=0;
 const snapshot=path=>({id:path.split('/').at(-1),exists:records.has(path),data:()=>records.get(path)});
 const collection=path=>({
  doc(id){const key=`${path}/${id||'event'+ ++serial}`;return {path:key,id:id||key.split('/').at(-1),get:async()=>snapshot(key),collection:name=>collection(`${key}/${name}`)};},
  where(field,operator,value){return {...this,async get(){return {docs:[...records.keys()].filter(key=>key.startsWith(`${path}/`)&&key.split('/').length===path.split('/').length+1&&operator==='array-contains'&&records.get(key)?.[field]?.includes(value)).map(snapshot)};}};},
  limit(){return this;},
  async get(){return {docs:[...records.keys()].filter(key=>key.startsWith(`${path}/`)&&key.split('/').length===path.split('/').length+1).map(snapshot)};}
 });
 const db={collection,async runTransaction(fn){const writes=[];const tx={get:ref=>Promise.resolve(snapshot(ref.path)),set:(ref,value,opts)=>writes.push([ref.path,value,opts?.merge]),create:(ref,value)=>writes.push([ref.path,value,false])};const result=await fn(tx);for(const [key,value,merge] of writes)records.set(key,merge?{...(records.get(key)||{}),...value}:value);return result;}};
 const handlers=register({onCall:(_options,fn)=>fn,HttpsError,db,admin:{firestore:{FieldValue:{serverTimestamp:()=>Date.now()}}}});
 const req=(uid,data={},token={})=>({auth:{uid,token:{email_verified:true,...token}},data:{expectedSchoolId:'s',...data}});
 return {handlers,records,req};
}
test('only cloud-confirmed absences appear, with linked parents and open status',async()=>{
 const {handlers,req}=fixture();
 const result=await handlers.listAbsenceFollowUps(req('teacher',{date:'2026-12-07'}));
 assert.equal(result.rows.length,1);
 assert.equal(result.rows[0].studentId,'p1');
 assert.equal(result.rows[0].status,'needed');
 assert.equal(result.rows[0].parents[0].email,'parent@example.com');
});
test('staff can record a response and resolve a confirmed absence with an audit event',async()=>{
 const {handlers,records,req}=fixture();
 await handlers.saveAbsenceFollowUp(req('teacher',{studentId:'p1',date:'2026-12-07',status:'closed',contactMethod:'parent-chat',response:'Parent reports learner is unwell; school will check tomorrow.'}));
 const result=await handlers.listAbsenceFollowUps(req('head',{date:'2026-12-07'}));
 assert.equal(result.rows[0].status,'closed');
 assert.match(result.rows[0].response,/unwell/);
 assert.equal([...records.keys()].filter(key=>key.includes('/absenceFollowUps/')&&key.includes('/events/')).length,1);
});
test('permission and current absence checks prevent another class or changed marks from being followed up',async()=>{
 const {handlers,records,req}=fixture();
 await assert.rejects(handlers.saveAbsenceFollowUp(req('teacher',{studentId:'p2',date:'2026-12-07',status:'needed',contactMethod:'none',response:''})),error=>error.code==='permission-denied');
 await assert.rejects(handlers.saveAbsenceFollowUp(req('head',{studentId:'p1',date:'2026-12-07',status:'closed',contactMethod:'phone',response:''})),error=>error.code==='invalid-argument');
 const markKey=`schools/s/attendance/${encodeURIComponent('c1__Term 1__2026/2027__2026-12-07')}`;
 records.set(markKey,{entries:{p1:'P'}});
 await assert.rejects(handlers.saveAbsenceFollowUp(req('head',{studentId:'p1',date:'2026-12-07',status:'needed',contactMethod:'none',response:''})),error=>error.code==='failed-precondition');
 assert.equal((await handlers.listAbsenceFollowUps(req('head',{date:'2026-12-07'}))).rows.length,0);
 await assert.rejects(handlers.listAbsenceFollowUps(req('parent',{date:'2026-12-07'})),error=>error.code==='permission-denied');
});
test('follow-up listing and saving reject out-of-term and closed dates',async()=>{
 const {handlers,records,req}=fixture();
 for(const date of ['2026-08-31','2026-12-21']){
  await assert.rejects(handlers.listAbsenceFollowUps(req('head',{date})),error=>error.code==='failed-precondition');
  await assert.rejects(handlers.saveAbsenceFollowUp(req('head',{studentId:'p1',date,status:'needed',contactMethod:'none',response:''})),error=>error.code==='failed-precondition');
 }
 const date='2026-12-07';
 records.set(`schools/s/schoolCalendar/${encodeURIComponent('Term 1__2026/2027__'+date)}`,{type:'strike'});
 await assert.rejects(handlers.listAbsenceFollowUps(req('head',{date})),error=>error.code==='failed-precondition');
 await assert.rejects(handlers.saveAbsenceFollowUp(req('head',{studentId:'p1',date,status:'needed',contactMethod:'none',response:''})),error=>error.code==='failed-precondition');
});
test('attendance includes a follow-up mode and script after the main app',()=>{
 const html=fs.readFileSync('index.html','utf8');
 assert.match(html,/data-mode="follow-up"/);
 assert.match(html,/id="attendanceFollowUpApp"/);
 assert.ok(html.indexOf('src="absence-followup.js"')>html.indexOf('src="app-4.js'));
});
