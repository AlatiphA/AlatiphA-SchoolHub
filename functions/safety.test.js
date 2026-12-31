const {test}=require('node:test');const assert=require('node:assert/strict');
const {register,mergeEdit,reportStaff,archiveParts}=require('./safety');
class HttpsError extends Error{constructor(code,message){super(message);this.code=code;}}
function fixture(){
 const records=new Map([
 ['users/head',{schoolId:'s',role:'headteacher',status:'active'}],
 ['users/teacher',{schoolId:'s',role:'teacher',status:'active',assignedClassIds:['c1'],assignedSubjectIds:['math']}],
 ['users/disabled',{schoolId:'s',role:'teacher',status:'disabled'}],
 ['schools/s',{profile:{schoolName:'Test',currentYear:'2026/2027',currentTerm:'Term 1',termDates:{'Term 1__2026/2027':{start:'2026-09-01',end:'2026-12-18'}}}}],
 ['schools/s/classes/c1',{name:'Class 1'}],['schools/s/classes/c2',{name:'Class 2'}],
 ['schools/s/students/p1',{id:'p1',name:'Pupil',classId:'c1',isActive:true}],
 ['schools/s/staff/h',{name:'Head',role:'headteacher',bankAccount:'SECRET',ghanaCard:'SECRET'}]
 ]);let failCommit=false;
 let generatedId=0;
 const ref=path=>({path,collection:name=>ref(path+'/'+name),doc:id=>ref(path+'/'+(id||'generated-'+(++generatedId))),orderBy:()=>ref(path),limit:()=>ref(path),where:(field,op,value)=>({...ref(path),query:{field,op,value}})});
 const get=async r=>{
  if(r.path.split('/').length%2===1){const docs=[...records].filter(([k,v])=>k.startsWith(r.path+'/')&&k.split('/').length===r.path.split('/').length+1&&(!r.query||v[r.query.field]===r.query.value)).map(([k,v])=>({id:k.split('/').at(-1),data:()=>structuredClone(v)}));return {docs};}
  return {exists:records.has(r.path),data:()=>structuredClone(records.get(r.path))};
 };
 const db={collection:ref,runTransaction:async fn=>{const writes=[];const tx={get,set:(r,v,options)=>writes.push(['set',r.path,options?.merge?{...(records.get(r.path)||{}),...v}:v]),create:(r,v)=>{if(records.has(r.path))throw Error('already exists');writes.push(['set',r.path,v]);},update:(r,v)=>writes.push(['set',r.path,{...records.get(r.path),...v}]),delete:r=>writes.push(['delete',r.path])};const result=await fn(tx);if(failCommit)throw Error('injected commit failure');writes.forEach(([op,k,v])=>{if(op==='delete')records.delete(k);else records.set(k,v);});return result;}};
 const firestore={FieldValue:{serverTimestamp:()=>123}};
 const handlers=register({db,onCall:(_,fn)=>fn,HttpsError,admin:{firestore}});
 return {records,handlers,setFail:()=>failCommit=true,req:(data,uid='head')=>({auth:{uid},data:data.mode==='rollover'?{expectedTerm:records.get('schools/s').profile.currentTerm,expectedRoster:Object.fromEntries([...records].filter(([k,v])=>k.startsWith('schools/s/students/')&&v.isActive!==false).map(([k,v])=>[k.split('/').at(-1),v.classId])),...data}:data})};
}
test('leaf merge clears a score without losing another device subject edit',()=>{
 const base={p:{math:{e:60},english:{e:50}}},desired={p:{math:{},english:{e:50}}},remote={p:{math:{e:60},english:{e:75}}};
 assert.deepEqual(mergeEdit(base,desired,remote,()=>{}),{p:{math:{},english:{e:75}}});
 assert.throws(()=>mergeEdit({e:60},{e:70},{e:80},()=>{}),/conflict/);
});
test('entity transaction merges independent student changes and retains same-field conflicts',async()=>{
 const f=fixture(),base={id:'p1',name:'Pupil',classId:'c1',isActive:true};
 await f.handlers.saveSchoolEntity(f.req({field:'students',key:'p1',base,value:{...base,name:'Updated'}},'teacher'));
 const merged=await f.handlers.saveSchoolEntity(f.req({field:'students',key:'p1',base,value:{...base,phone:'0240000000'}},'head'));
 assert.equal(merged.value.name,'Updated');assert.equal(merged.value.phone,'0240000000');
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'students',key:'p1',base,value:{...base,name:'Conflicting'}},'teacher')),e=>e.code==='aborted');
 assert.equal(f.records.get('schools/s/students/p1').name,'Updated');
});
test('entity transaction enforces class, school membership, deletion and staff identity',async()=>{
 const f=fixture(),base={id:'p1',name:'Pupil',classId:'c1',isActive:true};
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'students',key:'p1',base,value:{...base,classId:'c2'}},'teacher')),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'students',key:'p1',base,value:{...base,name:'No'}},'disabled')),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'students',key:'p1',base,value:{...base,name:'No'},expectedSchoolId:'other'},'head')),e=>e.code==='failed-precondition');
 f.records.delete('schools/s/students/p1');f.records.set('schools/s/deletedRecords/students__p1',{version:'deleted'});
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'students',key:'p1',base:null,value:base},'head')),e=>e.code==='failed-precondition');
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'staff',key:'h',base:{name:'Head',role:'headteacher',bankAccount:'SECRET',ghanaCard:'SECRET'},value:{name:'Head',role:'headteacher',bankAccount:'SECRET',ghanaCard:'SECRET',userUid:'teacher'}},'head')),e=>e.code==='permission-denied');
});
test('class, subject, staff and calendar saves use the same conflict transaction',async()=>{
 for(const [field,key,value] of [['classes','c1',{id:'c1',name:'Class 1'}],['subjects','math',{id:'math',name:'Mathematics'}],['staff','h',{name:'Head',role:'headteacher',bankAccount:'SECRET',ghanaCard:'SECRET'}],['schoolCalendar','Term 1__2026/2027__2026-12-02',{type:'open'}]]){
  const f=fixture(),id=field==='schoolCalendar'?encodeURIComponent(key):key,ref='schools/s/'+field+'/'+id;
  if(!f.records.has(ref))f.records.set(ref,value);
  await assert.rejects(f.handlers.saveSchoolEntity(f.req({field,key,base:value,value:{...value,name:'Denied'}},'teacher')),e=>e.code==='permission-denied');
  const saved=await f.handlers.saveSchoolEntity(f.req({field,key,base:value,value:{...value,name:'Changed'}},'head'));
  assert.equal(saved.value.name,'Changed');assert.equal(f.records.get(ref).name,'Changed');
  await assert.rejects(f.handlers.saveSchoolEntity(f.req({field,key,base:value,value:{...value,name:'Other'}},'head')),e=>e.code==='aborted');
 }
});
test('Class Teacher assignments require teaching Staff and role changes cannot strand a class',async()=>{
 const f=fixture(),classBase={name:'Class 1'};
 f.records.set('schools/s/staff/security',{name:'Security',role:'Security'});
 const before=structuredClone([...f.records]);
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'classes',key:'c1',base:classBase,value:{...classBase,classTeacherId:'security'}})),e=>e.code==='failed-precondition');
 assert.deepEqual([...f.records],before);
 for(const role of ['Teacher','Head Teacher','Assistant Head Teacher']){
  const staffId=role.replaceAll(' ','-');
  f.records.set('schools/s/staff/'+staffId,{name:role,role});
  const base={...f.records.get('schools/s/classes/c1')};
  const saved=await f.handlers.saveSchoolEntity(f.req({field:'classes',key:'c1',base,value:{...base,classTeacherId:staffId}}));
  assert.equal(saved.value.classTeacherId,staffId);
 }
 const assignedId='Assistant-Head-Teacher',staffBase={...f.records.get('schools/s/staff/'+assignedId)};
 await assert.rejects(f.handlers.saveSchoolEntity(f.req({field:'staff',key:assignedId,base:staffBase,value:{...staffBase,role:'Security'}})),e=>e.code==='failed-precondition');
 assert.equal(f.records.get('schools/s/staff/'+assignedId).role,'Assistant Head Teacher');
});
test('calendar date changes merge independent edits and move atomically',async()=>{
 const f=fixture(),key='Term 1__2026/2027__2026-12-02',next='Term 1__2026/2027__2026-12-03',path='schools/s/schoolCalendar/';
 const base={term:'Term 1',year:'2026/2027',date:'2026-12-02',type:'holiday',note:'Old'};
 f.records.set(path+encodeURIComponent(key),base);
 await f.handlers.changeSchoolCalendar(f.req({key,base,value:{...base,note:'New'}},'head'));
 await assert.rejects(f.handlers.changeSchoolCalendar(f.req({key,base,value:{...base,note:'Other'}},'head')),e=>e.code==='aborted');
 assert.equal(f.records.get(path+encodeURIComponent(key)).note,'New');
 await f.handlers.changeSchoolCalendar(f.req({key:next,base:null,value:{...base,date:'2026-12-03'},previousKey:key,previousBase:{...base,note:'New'}},'head'));
 assert.equal(f.records.has(path+encodeURIComponent(key)),false);
 assert.equal(f.records.get(path+encodeURIComponent(next)).date,'2026-12-03');
});
test('calendar changes reject stale deletion, changed source and unauthorized accounts',async()=>{
 const f=fixture(),key='Term 1__2026/2027__2026-12-02',base={term:'Term 1',date:'2026-12-02',type:'holiday'};
 const path='schools/s/schoolCalendar/'+encodeURIComponent(key);f.records.set(path,base);
 await assert.rejects(f.handlers.changeSchoolCalendar(f.req({key,base,value:null},'teacher')),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.changeSchoolCalendar(f.req({key,base,value:null,expectedSchoolId:'other'},'head')),e=>e.code==='failed-precondition');
 f.records.set(path,{...base,note:'Edited elsewhere'});
 await assert.rejects(f.handlers.changeSchoolCalendar(f.req({key,base,value:null},'head')),e=>e.code==='aborted');
 assert(f.records.has(path));
});
test('Head Teacher Staff link is transactional and cannot claim another account',async()=>{
 const f=fixture(),base={name:'Head',role:'headteacher',bankAccount:'SECRET',ghanaCard:'SECRET'};
 const saved=await f.handlers.ensureHeadStaffLink(f.req({record:{...base,id:'h',role:'Head Teacher',userUid:'head'},base}));
 assert.equal(saved.staffId,'h');assert.equal(f.records.get('users/head').staffId,'h');assert.equal(f.records.get('schools/s/staff/h').userUid,'head');
 await assert.rejects(f.handlers.ensureHeadStaffLink(f.req({record:{...base,id:'h',role:'Head Teacher',userUid:'teacher'},base})),e=>e.code==='invalid-argument');
 await assert.rejects(f.handlers.ensureHeadStaffLink(f.req({record:{...base,id:'h',role:'Head Teacher',userUid:'teacher'},base},'teacher')),e=>e.code==='permission-denied');
});
test('Head Teacher Staff linking rejects a changed personnel field',async()=>{
 const f=fixture(),base={name:'Head',role:'headteacher',bankAccount:'SECRET',ghanaCard:'SECRET'};
 f.records.get('schools/s/staff/h').bankAccount='NEW';
 await assert.rejects(f.handlers.ensureHeadStaffLink(f.req({record:{...base,id:'h',role:'Head Teacher',bankAccount:'LOCAL',userUid:'head'},base})),e=>e.code==='aborted');
 assert.equal(f.records.get('users/head').staffId,undefined);
});
test('recovery preserves a newer cloud record and clears a deletion marker only for an absent record',async()=>{
 const f=fixture(),id='recovered',path='schools/s/students/'+id;
 f.records.set('schools/s/deletedRecords/students__'+id,{version:'old'});
 const input={field:'students',records:[{id,name:'Recovered',classId:'c1'}]};
 const result=await f.handlers.restoreSchoolEntities(f.req(input));
 assert.equal(result.restored,1);assert.equal(f.records.has('schools/s/deletedRecords/students__'+id),false);
 f.records.set(path,{id,name:'Newer cloud name',classId:'c1'});
 const again=await f.handlers.restoreSchoolEntities(f.req(input));
 assert.equal(again.restored,0);assert.equal(again.saved[0].name,'Newer cloud name');
 await assert.rejects(f.handlers.restoreSchoolEntities(f.req(input,'teacher')),e=>e.code==='permission-denied');
});
test('deletion rejects changed or linked records and checks class dependencies on the server',async()=>{
 const f=fixture(),base={id:'p1',name:'Pupil',classId:'c1',isActive:true};
 await assert.rejects(f.handlers.deleteSchoolEntities(f.req({field:'students',bases:{p1:{...base,name:'Stale'}}})),e=>e.code==='aborted');
 await assert.rejects(f.handlers.deleteSchoolEntities(f.req({field:'classes',bases:{c1:{id:'c1',name:'Class 1'}}})),e=>e.code==='failed-precondition');
 const done=await f.handlers.deleteSchoolEntities(f.req({field:'students',bases:{p1:base}},'teacher'));
 assert.equal(done.deleted,1);assert.equal(f.records.has('schools/s/students/p1'),false);
 assert(f.records.has('schools/s/deletedRecords/students__p1'));
 f.records.get('schools/s/staff/h').userUid='head';
 await assert.rejects(f.handlers.deleteSchoolEntities(f.req({field:'staff',bases:{h:{...f.records.get('schools/s/staff/h'),id:'h'}}})),e=>e.code==='failed-precondition');
});
test('class deletion sees historical containers even when their classId metadata is missing',async()=>{
 const f=fixture();f.records.delete('schools/s/students/p1');
 f.records.set('schools/s/grades/'+encodeURIComponent('c1__Term 1__2022/2023'),{entries:{p1:{math:{e:0}}}});
 await assert.rejects(f.handlers.deleteSchoolEntities(f.req({field:'classes',bases:{c1:{id:'c1',name:'Class 1'}}})),e=>e.code==='failed-precondition');
 assert.equal(f.records.has('schools/s/classes/c1'),true);
});
test('image reference transaction checks ownership and preserves unrelated student data',async()=>{
 const f=fixture(),path='schools/s/student-photos/c1/p1',base={storagePath:'',sourceUrl:''};
 await f.handlers.updateSchoolImageReference(f.req({kind:'student',id:'p1',storagePath:path,base},'teacher'));
 assert.equal(f.records.get('schools/s/students/p1').photoStoragePath,path);
 assert.equal(f.records.get('schools/s/students/p1').name,'Pupil');
 await assert.rejects(f.handlers.updateSchoolImageReference(f.req({kind:'student',id:'p1',storagePath:'schools/other/student-photos/c1/p1',base},'head')),e=>e.code==='invalid-argument');
 await assert.rejects(f.handlers.updateSchoolImageReference(f.req({kind:'student',id:'p1',storagePath:'schools/s/student-photos/c2/p1',base},'teacher')),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.updateSchoolImageReference(f.req({kind:'staff',id:'h',storagePath:'schools/s/signatures/h',base},'teacher')),e=>e.code==='permission-denied');
});
test('teacher writes require active class and subject permissions',async()=>{
 const f=fixture();const input={field:'grades',key:'c1__Term 1__2026/2027',base:{},value:{p1:{math:{e:75}}}};
 await f.handlers.saveSchoolRecord(f.req(input,'teacher'));
 for(const [uid,value,key] of [['disabled',input.value,input.key],['teacher',{p1:{english:{e:80}}},input.key],['teacher',input.value,'c2__Term 1__2026/2027']])await assert.rejects(f.handlers.saveSchoolRecord(f.req({...input,value,key},uid)),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.saveSchoolRecord({data:input}),e=>e.code==='unauthenticated');
});
test('delegated Assistant Head can save staff attendance and review corrections only while linked',async()=>{
 const f=fixture(),key='Term 1__2026/2027__2026-12-02';
 const input={field:'teacherAttendance',key,base:{},value:{term:'Term 1',year:'2026/2027',date:'2026-12-02',entries:{assistant:'P'}}};
 f.records.set('schools/s/staff/assistant',{name:'Assistant',role:'Assistant Head Teacher',userUid:'teacher'});
 const user=f.records.get('users/teacher');user.staffId='assistant';user.canMarkStaffAttendance=true;
 await f.handlers.saveSchoolRecord(f.req(input,'teacher'));
 assert.equal(f.records.get('schools/s/teacherAttendance/'+encodeURIComponent(key)).entries.assistant,'P');
 assert.deepEqual((await f.handlers.getAttendanceCorrectionHistory(f.req({field:'teacherAttendance',key},'teacher'))).events,[]);
 user.canMarkStaffAttendance=false;
 await assert.rejects(f.handlers.saveSchoolRecord(f.req(input,'teacher')),e=>e.code==='permission-denied');
 user.canMarkStaffAttendance=true;f.records.get('schools/s/staff/assistant').role='Cashier';
 await assert.rejects(f.handlers.getAttendanceCorrectionHistory(f.req({field:'teacherAttendance',key},'teacher')),e=>e.code==='permission-denied');
});
test('server conflicts and deletion markers reject stale edits',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',id=encodeURIComponent(key);
 f.records.set('schools/s/grades/'+id,{classId:'c1',entries:{p1:{math:{e:90}}}});
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base:{p1:{math:{e:60}}},value:{p1:{math:{e:70}}}},'teacher')),e=>e.code==='aborted');
 f.records.set('schools/s/deletedRecords/grades__'+id,{});
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base:{},value:{p1:{math:{e:90}}}},'teacher')),e=>e.code==='failed-precondition');
});
test('staff response excludes personnel identifiers and bank details',async()=>{
 const f=fixture(),result=await f.handlers.getSchoolReportStaff(f.req({},'teacher'));
 assert.deepEqual(result.staff,[{id:'h',name:'Head',role:'headteacher'}]);
 assert.deepEqual(reportStaff({name:'n',bankAccount:'secret'},'x'),{id:'x',name:'n'});
});
test('rollover commits archive and roster together and retry is idempotent',async()=>{
 const f=fixture(),input={mode:'rollover',expectedRoster:{p1:'c1'},fromYear:'2026/2027',toYear:'2027/2028',decisions:{p1:{decision:'promote',destinationClassId:'c2'}}};
 await f.handlers.applySchoolYearChange(f.req(input));
 assert.equal(f.records.get('schools/s/students/p1').classId,'c2');assert.equal(f.records.get('schools/s').profile.currentYear,'2027/2028');
 assert.equal((await f.handlers.applySchoolYearChange(f.req(input))).repeated,true);
 const g=fixture();g.setFail();await assert.rejects(g.handlers.applySchoolYearChange(g.req(input)),/injected/);
 assert.equal(g.records.get('schools/s/students/p1').classId,'c1');assert.equal([...g.records.keys()].some(k=>k.includes('yearRollovers')),false);
});
test('oversized rollover and foreign-school restore fail before any writes',async()=>{
 const f=fixture(),decisions={};for(let i=0;i<451;i++){f.records.set('schools/s/students/p'+i,{id:'p'+i,classId:'c1'});decisions['p'+i]={decision:'repeat'};}
 await assert.rejects(f.handlers.applySchoolYearChange(f.req({mode:'rollover',fromYear:'2026/2027',toYear:'2027/2028',decisions})),e=>e.code==='resource-exhausted');
 assert.equal(f.records.get('schools/s').profile.currentYear,'2026/2027');
 await assert.rejects(f.handlers.applySchoolYearChange(f.req({mode:'restore',snapshot:{schoolId:'other',type:'academic-year-rollover',data:{students:[],settings:{}}}})),e=>e.code==='invalid-argument');
});
test('UTF-8 archives preserve non-ASCII characters at byte boundaries',()=>{
 const value={text:'🎒 école '.repeat(60000)};const chunks=archiveParts(value);
 assert(chunks.every(c=>Buffer.byteLength(c)<250000));assert.deepEqual(JSON.parse(Buffer.concat(chunks.map(c=>Buffer.from(c,'base64'))).toString()),value);
});
test('fresh entry after a clear is accepted but older devices stay blocked',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',id=encodeURIComponent(key),input={field:'grades',key,base:{},value:{p1:{math:{e:50}}}};
 f.records.set('schools/s/deletedRecords/grades__'+id,{version:'clear-1'});
 await assert.rejects(f.handlers.saveSchoolRecord(f.req(input,'teacher')),e=>e.code==='failed-precondition');
 await f.handlers.saveSchoolRecord(f.req({...input,deletionVersion:'clear-1'},'teacher'));
 assert.equal(f.records.get('schools/s/grades/'+id).entries.p1.math.e,50);
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({...input,value:{p1:{math:{c:20}}}},'teacher')),e=>e.code==='failed-precondition');
});
test('attendance always retains its queryable class and deleted classes reject edits',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027__2026-09-23';
 await f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base:{},value:{entries:{p1:'present'}}},'teacher'));
 assert.equal(f.records.get('schools/s/attendance/'+encodeURIComponent(key)).classId,'c1');
 f.records.delete('schools/s/classes/c1');
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key:'c1__Term 1__2026/2027',base:{},value:{}})),e=>e.code==='failed-precondition');
});
test('saved pupil mark changes require a reason and retain an immutable old/new audit event',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027__2026-09-23',path='schools/s/attendance/'+encodeURIComponent(key);
 const initial={classId:'c1',term:'Term 1',year:'2026/2027',date:'2026-09-23',entries:{p1:'P'}};
 await f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base:{},value:initial},'teacher'));
 const changed={...initial,entries:{p1:'A'}};
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base:initial,value:changed},'teacher')),e=>e.code==='failed-precondition');
 assert.equal(f.records.get(path).entries.p1,'P');
 const result=await f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base:initial,value:changed,correctionReason:'Parent confirmed absence'},'teacher'));
 assert.equal(result.corrections,1);
 assert.equal(f.records.get(path).entries.p1,'A');
 const events=[...f.records].filter(([name])=>name.startsWith('schools/s/attendanceCorrectionHistory/')&&name.includes('/events/')).map(([,event])=>event);
 assert.equal(events.length,1);
 assert.deepEqual([events[0].personId,events[0].oldMark,events[0].newMark,events[0].reason,events[0].changedByUid],['p1','P','A','Parent confirmed absence','teacher']);
 assert(Number.isFinite(events[0].atMs));
 const history=await f.handlers.getAttendanceCorrectionHistory(f.req({field:'attendance',key},'teacher'));
 assert.equal(history.events.length,1);
 assert.equal(history.events[0].reason,'Parent confirmed absence');
 await assert.rejects(f.handlers.getAttendanceCorrectionHistory(f.req({field:'attendance',key:'c2__Term 1__2026/2027__2026-09-23'},'teacher')),e=>e.code==='permission-denied');
});
test('teacher and non-teaching corrections stay separate and clearing a saved mark is recorded',async()=>{
 const f=fixture();
 for(const [key,extra] of [['Term 1__2026/2027__2026-09-23',{}],['nonTeaching__Term 1__2026/2027__2026-09-23',{register:'nonTeaching'}]]){
  const initial={term:'Term 1',year:'2026/2027',date:'2026-09-23',entries:{h:'P'},...extra};
  if(extra.register)f.records.set('schools/s/staff/h',{name:'Staff',role:'Cashier'});
  await f.handlers.saveSchoolRecord(f.req({field:'teacherAttendance',key,base:{},value:initial}));
  const cleared={...initial,entries:{}};
  await f.handlers.saveSchoolRecord(f.req({field:'teacherAttendance',key,base:initial,value:cleared,correctionReason:'Correcting register entry'}));
  const history=await f.handlers.getAttendanceCorrectionHistory(f.req({field:'teacherAttendance',key}));
  assert.equal(history.events.length,1);
  assert.equal(history.events[0].oldMark,'P');assert.equal(history.events[0].newMark,'');
 }
});
test('cloud rejects out-of-term attendance writes and corrections in every register',async()=>{
 const f=fixture();f.records.set('schools/s/staff/cashier',{role:'Cashier'});
 for(const [field,prefix,extra,person] of [
  ['attendance','c1__',{},'p1'],
  ['teacherAttendance','',{},'h'],
  ['teacherAttendance','nonTeaching__',{register:'nonTeaching'},'cashier']
 ]){
  for(const date of ['2026-08-31','2026-12-21']){
   const key=prefix+`Term 1__2026/2027__${date}`;
   const value={...extra,term:'Term 1',year:'2026/2027',date,entries:{[person]:'P'}};
   await assert.rejects(f.handlers.saveSchoolRecord(f.req({field,key,base:{},value})),error=>error.code==='failed-precondition');
   assert.equal(f.records.has(`schools/s/${field}/${encodeURIComponent(key)}`),false);
  }
 }
 const date='2026-09-08',key=`c1__Term 1__2026/2027__${date}`;
 const initial={term:'Term 1',year:'2026/2027',date,entries:{p1:'P'}};
 await f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base:{},value:initial}));
 f.records.get('schools/s').profile.termDates['Term 1__2026/2027'].start='2026-09-09';
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base:initial,value:{...initial,entries:{p1:'A'}},correctionReason:'Reviewing absence'})),error=>error.code==='failed-precondition');
 assert.equal(f.records.get(`schools/s/attendance/${encodeURIComponent(key)}`).entries.p1,'P');
});
test('legacy migration preserves newer and explicitly deleted records',async()=>{
 const f=fixture();f.records.get('schools/s').students=[{id:'p1',name:'Old'},{id:'gone',classId:'c1'},{id:'new',classId:'c1'}];
 f.records.get('schools/s').grades={'c1__Term 1__2026/2027':{p1:{math:{e:55}}}};
 f.records.set('schools/s/deletedRecords/students__gone',{});
 await f.handlers.migrateSchoolLegacy(f.req({}));
 assert.equal(f.records.get('schools/s/students/p1').name,'Pupil');
 assert.equal(f.records.has('schools/s/students/gone'),false);
 assert.equal(f.records.get('schools/s/students/new').classId,'c1');
 assert.equal(f.records.get('schools/s').students,undefined);
 assert.equal(f.records.get('schools/s').schemaVersion,4);
 await assert.rejects(f.handlers.migrateSchoolLegacy(f.req({},'teacher')),e=>e.code==='permission-denied');
});

test('deleting a student with grades syncs and preserves other pupils and concurrent edits',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',path='schools/s/grades/'+encodeURIComponent(key);
 const base={p1:{math:{c:25,e:70},english:{e:80}},p2:{math:{e:60}}};
 f.records.set(path,{classId:'c1',entries:{...base,p2:{math:{e:85}}}});
 f.records.delete('schools/s/students/p1');
 const input={field:'grades',key,base,value:{p2:base.p2}};
 await f.handlers.saveSchoolRecord(f.req(input));
 assert.deepEqual(f.records.get(path).entries,{p2:{math:{e:85}}});
 await f.handlers.saveSchoolRecord(f.req(input));
 assert.deepEqual(f.records.get(path).entries,{p2:{math:{e:85}}});
});

test('grade container deletion retains subject permissions and is atomic',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',path='schools/s/grades/'+encodeURIComponent(key);
 const base={p1:{math:{c:25,e:70},english:{e:80}}};
 f.records.set(path,{classId:'c1',entries:base});
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base,value:{}},'teacher')),e=>e.code==='permission-denied');
 assert.deepEqual(f.records.get(path).entries,base);
 await f.handlers.saveSchoolRecord(f.req({field:'grades',key,base,value:{p1:{english:{e:80}}}},'teacher'));
 assert.deepEqual(f.records.get(path).entries,{p1:{english:{e:80}}});
 const mathOnly={p1:{math:{e:70}}};f.records.set(path,{classId:'c1',entries:mathOnly});
 await f.handlers.saveSchoolRecord(f.req({field:'grades',key,base:mathOnly,value:{}},'teacher'));
 assert.deepEqual(f.records.get(path).entries,{});
});

test('student grade deletion rejects concurrent changes and malformed replacements',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',path='schools/s/grades/'+encodeURIComponent(key);
 const base={p1:{math:{e:70}}},remote={p1:{math:{e:75}}};
 f.records.set(path,{classId:'c1',entries:remote});
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base,value:{}})),e=>e.code==='aborted');
 assert.deepEqual(f.records.get(path).entries,remote);
 for(const value of [{p1:null},{p1:10},{p1:{math:null}},{p1:{math:{wrong:1}}}]) {
  await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base:remote,value})),e=>e.code==='invalid-argument');
 }
 assert.deepEqual(f.records.get(path).entries,remote);
});

test('teachers can finish all-subject cleanup only for deleted pupils in their assigned class',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',path='schools/s/grades/'+encodeURIComponent(key);
 const base={p1:{math:{e:70},english:{e:85}},p2:{english:{e:55}}};
 f.records.set(path,{classId:'c1',entries:base});
 const input={field:'grades',key,base,value:{p2:base.p2}};
 await assert.rejects(f.handlers.saveSchoolRecord(f.req(input,'teacher')),e=>e.code==='permission-denied');
 f.records.set('schools/s/deletedRecords/students__p1',{collection:'students',id:'p1'});
 f.records.delete('schools/s/students/p1');
 await f.handlers.saveSchoolRecord(f.req(input,'teacher'));
 assert.deepEqual(f.records.get(path).entries,{p2:{english:{e:55}}});
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({...input,key:'c2__Term 1__2026/2027'},'teacher')),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({...input,value:{p1:{english:{e:90}},p2:base.p2}},'teacher')),e=>e.code==='permission-denied');
});

test('object key order does not produce false conflicts when deleting grade containers',()=>{
 const base={p:{math:{c:20,e:70},english:{e:80}}};
 const remote={p:{english:{e:80},math:{e:70,c:20}}};
 assert.deepEqual(mergeEdit(base,{},remote,()=>{}),{});
});

for(const field of ['grades','remarks','attendance'])test(`confirmed pupil deletion resolves stale ${field} cleanup without changing surviving pupils`,async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027'+(field==='attendance'?'__2026-09-23':''),path='schools/s/'+field+'/'+encodeURIComponent(key);
 const old=field==='attendance'?{p1:'P',p2:'A'}:{p1:{math:{e:70}},p2:{math:{e:50}}};
 const latest=field==='attendance'?{p1:'A',p2:'L'}:{p1:{math:{e:90}},p2:{math:{e:85}}};
 const wrap=x=>field==='attendance'?{entries:x}:x;
 f.records.set(path,{classId:'c1',entries:latest});
 f.records.delete('schools/s/students/p1');
 f.records.set('schools/s/deletedRecords/students__p1',{collection:'students',id:'p1'});
 const input={field,key,base:wrap(old),value:wrap({p2:old.p2})};
 await f.handlers.saveSchoolRecord(f.req(input));
 assert.deepEqual(f.records.get(path).entries,{p2:latest.p2});
 await f.handlers.saveSchoolRecord(f.req(input));
 assert.deepEqual(f.records.get(path).entries,{p2:latest.p2});
});

test('deletion cleanup does not hide surviving-pupil conflicts or delete a restored pupil',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',path='schools/s/grades/'+encodeURIComponent(key);
 const base={p1:{math:{e:70}},p2:{math:{e:50}}};
 const remote={p1:{math:{e:90}},p2:{math:{e:85}}};
 f.records.set(path,{classId:'c1',entries:remote});
 f.records.set('schools/s/deletedRecords/students__p1',{collection:'students',id:'p1'});
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base,value:{p2:base.p2}})),e=>e.code==='aborted');
 f.records.delete('schools/s/students/p1');
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base,value:{p2:{math:{e:60}}}})),e=>e.code==='aborted');
 assert.deepEqual(f.records.get(path).entries,remote);
});

function personalFixture(){
 const f=fixture();f.records.get('users/teacher').staffId='t';
 f.records.set('schools/s/staff/t',{name:'Teacher Name',userUid:'teacher',staffId:'EMP1',role:'Teacher',phone:'0123',bankAccount:'12345',rank:'Rank',internalNote:'PRIVATE'});
 return f;
}
test('approved teacher sees only their linked personal record and updates allowed fields',async()=>{
 const f=personalFixture();
 const loaded=await f.handlers.getMyStaffProfile(f.req({},'teacher'));
 assert.equal(loaded.profile.bankAccount,'12345');assert.equal(loaded.profile.staffId,'EMP1');assert.equal(loaded.profile.internalNote,undefined);
 await f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{phone:'0123'},changes:{phone:'0456'}},'teacher'));
 assert.equal(f.records.get('schools/s/staff/t').phone,'0456');assert.equal(f.records.get('schools/s/staff/t').rank,'Rank');
 assert.equal(f.records.get('schools/s/staff/h').name,'Head');
});
test('personal details reject disabled, unlinked, foreign and mismatched teacher accounts',async()=>{
 for(const mutation of [f=>f.records.get('users/teacher').status='disabled',f=>delete f.records.get('users/teacher').staffId,f=>f.records.get('users/teacher').schoolId='other',f=>f.records.get('schools/s/staff/t').userUid='other',f=>f.records.delete('schools/s/staff/t')]){
  const f=personalFixture();mutation(f);
  await assert.rejects(f.handlers.getMyStaffProfile(f.req({},'teacher')));
  await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{},changes:{name:'New'}},'teacher')));
 }
 const f=personalFixture();await assert.rejects(f.handlers.getMyStaffProfile({data:{}}),e=>e.code==='unauthenticated');
});
test('personal details cannot change school authority, other staff or invalid values',async()=>{
 const f=personalFixture();
 for(const changes of [{role:'Head Teacher'},{userUid:'other'},{staffId:'other'},{rank:'Director'},{isActive:'true'},{name:''},{dob:'2026-02-31'},{email:'bad'},{sex:'X'},{phone:42}])await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{},changes},'teacher')),e=>e.code==='invalid-argument');
 await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'h',base:{},changes:{name:'Other'}},'teacher')),e=>e.code==='failed-precondition');
});
test('personal changes preserve concurrent school changes and reject same-field conflicts',async()=>{
 const f=personalFixture();f.records.get('schools/s/staff/t').rank='New rank';
 await f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{phone:'0123'},changes:{phone:'0456'}},'teacher'));
 assert.equal(f.records.get('schools/s/staff/t').rank,'New rank');
 await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{phone:'0123'},changes:{phone:'0789'}},'teacher')),e=>e.code==='aborted');
 assert.equal(f.records.get('schools/s/staff/t').phone,'0456');
});

test('head teacher can atomically delete a subject with hidden historical grade references',async()=>{
 const f=fixture(),key='c1__Term 2__2025/2026',path='schools/s/grades/'+encodeURIComponent(key);
 f.records.set('schools/s/subjects/rme-old',{id:'rme-old',name:'Religious and Moral Education'});
 f.records.set(path,{classId:'c1',entries:{p1:{'rme-old':{c:20,e:70},math:{e:80}},p2:{'rme-old':{e:60}}}});
 const result=await f.handlers.deleteSubjectsWithGrades(f.req({subjectIds:['rme-old']}));
 assert.equal(result.gradeReferences,2);assert.equal(result.gradeDocuments,1);
 assert.equal(f.records.has('schools/s/subjects/rme-old'),false);
 assert.deepEqual(f.records.get(path).entries,{p1:{math:{e:80}}});
 assert.equal(f.records.get('schools/s/deletedRecords/subjects__rme-old').collection,'subjects');
 await assert.rejects(f.handlers.deleteSubjectsWithGrades(f.req({subjectIds:['math']},'teacher')),e=>e.code==='permission-denied');
});

test('profile relinking during editing rejects the old record and reads the new link',async()=>{
 const f=personalFixture();
 f.records.set('schools/s/staff/relinked',{name:'New linked record',userUid:'teacher',phone:'0999'});
 f.records.get('users/teacher').staffId='relinked';
 await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{phone:'0123'},changes:{phone:'0456'}},'teacher')),e=>e.code==='failed-precondition');
 assert.equal(f.records.get('schools/s/staff/t').phone,'0123');
 const result=await f.handlers.getMyStaffProfile(f.req({staffRecordId:'t',schoolId:'other'},'teacher'));
 assert.equal(result.staffRecordId,'relinked');assert.equal(result.profile.phone,'0999');
});

test('profile retry is idempotent and does not change account email or staff linkage',async()=>{
 const f=personalFixture(),user=structuredClone(f.records.get('users/teacher'));
 const request=f.req({staffRecordId:'t',base:{phone:'0123',email:''},changes:{phone:' 0456 ',email:'contact@example.com'}},'teacher');
 await f.handlers.updateMyStaffProfile(request);await f.handlers.updateMyStaffProfile(request);
 assert.equal(f.records.get('schools/s/staff/t').phone,'0456');
 assert.equal(f.records.get('schools/s/staff/t').userUid,'teacher');
 assert.deepEqual(f.records.get('users/teacher'),user);
});

test('profile validation and commit failure never save a partial update',async()=>{
 const f=personalFixture(),before=structuredClone(f.records.get('schools/s/staff/t'));
 for(const changes of [{phone:'0456',role:'Head Teacher'},{phone:'0456',email:'invalid'},{phone:'0456',dob:'2999-01-01'}]){
  await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{phone:'0123'},changes},'teacher')));
  assert.deepEqual(f.records.get('schools/s/staff/t'),before);
 }
 f.setFail();await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{phone:'0123'},changes:{phone:'0456'}},'teacher')),/injected/);
 assert.deepEqual(f.records.get('schools/s/staff/t'),before);
});

test('pending and rejected accounts cannot access My Details',async()=>{
 for(const status of ['pending','rejected']){
  const f=personalFixture();f.records.get('users/teacher').status=status;
  await assert.rejects(f.handlers.getMyStaffProfile(f.req({},'teacher')),e=>e.code==='permission-denied');
  await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{},changes:{}},'teacher')),e=>e.code==='permission-denied');
 }
});

test('Setup partial updates preserve cloud fields and retain a recovery copy',async()=>{
 const f=fixture();
 await f.handlers.saveSchoolProfile(f.req({changes:{registeredEmisNumber:'TMA/P123'},base:{registeredEmisNumber:null}}));
 assert.equal(f.records.get('schools/s').profile.currentYear,'2026/2027');
 assert.equal(f.records.get('schools/s').profile.registeredEmisNumber,'TMA/P123');
 assert.equal(f.records.get('schools/s/profileRecovery/previous').profile.schoolName,'Test');
});
test('Setup rejects stale defaults, destructive blanks and unauthorized changes',async()=>{
 const f=fixture(),before=structuredClone(f.records.get('schools/s'));
 for(const [base,changes,uid,code] of [
 [{schoolName:null},{schoolName:''},'head','aborted'],
 [{schoolName:'Test'},{schoolName:''},'head','failed-precondition'],
 [{currentYear:'2026/2027'},{currentYear:''},'head','failed-precondition'],
 [{schoolName:'Test'},{schoolName:'Changed'},'teacher','permission-denied'],
 [{schoolName:'Old'},{schoolName:'Changed'},'head','aborted']
 ])await assert.rejects(f.handlers.saveSchoolProfile(f.req({base,changes},uid)),e=>e.code===code);
 assert.deepEqual(f.records.get('schools/s'),before);
});

test('server preserves marks but rejects stale writes to a school strike date',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027__2026-09-25',cal=encodeURIComponent('Term 1__2026/2027__2026-09-25');
 f.records.set('schools/s/schoolCalendar/'+cal,{type:'strike'});
 const before=structuredClone([...f.records]);await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base:{},value:{entries:{p1:'P'}}},'teacher')),e=>e.code==='failed-precondition');assert.deepEqual([...f.records],before);
});

test('non-teaching attendance requires a Head Teacher, eligible staff and an open date',async()=>{
 const f=fixture(),key='nonTeaching__Term 1__2026/2027__2026-12-02';
 f.records.set('schools/s/staff/cashier',{name:'Cashier',role:'Cashier'});
 f.records.set('schools/s/staff/teacherStaff',{name:'Teacher',role:'Teacher'});
 const input={field:'teacherAttendance',key,base:{},value:{register:'nonTeaching',term:'Term 1',year:'2026/2027',date:'2026-12-02',entries:{cashier:'P'}}};
 await f.handlers.saveSchoolRecord(f.req(input));
 assert.equal(f.records.get('schools/s/teacherAttendance/'+encodeURIComponent(key)).entries.cashier,'P');
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({...input,key:'nonTeaching__Term 1__2026/2027__2026-12-03'},'teacher')),e=>e.code==='permission-denied');
 for(const entries of [{teacherStaff:'P'},{missing:'P'},{cashier:'S'}]){
  const other={...input,key:'nonTeaching__Term 1__2026/2027__2026-12-03',value:{...input.value,date:'2026-12-03',entries}};
  await assert.rejects(f.handlers.saveSchoolRecord(f.req(other)),e=>['failed-precondition','invalid-argument'].includes(e.code));
 }
 const closed={...input,key:'nonTeaching__Term 1__2026/2027__2026-12-05',value:{...input.value,date:'2026-12-05'}};
 await assert.rejects(f.handlers.saveSchoolRecord(f.req(closed)),e=>e.code==='failed-precondition');
});

test('queued record and profile writes reject a changed school inside the transaction',async()=>{const f=fixture();for(const [name,data]of [['saveSchoolRecord',{field:'grades',key:'c1__Term 1__2026/2027',base:{},value:{p1:{math:{e:75}}}}],['saveSchoolProfile',{changes:{schoolName:'New'},base:{schoolName:'Test'}}]]){await assert.rejects(f.handlers[name](f.req({...data,expectedSchoolId:'other'})),e=>e.code==='failed-precondition');}assert.equal(f.records.get('schools/s').profile.schoolName,'Test');});

test('teacher qualifications accept only shared choices and reject arbitrary new text',async()=>{const f=personalFixture();for(const key of ['academicQualification','professionalQualification']){for(const value of require('./staff-qualifications').choices[key]){const old=f.records.get('schools/s/staff/t')[key]||'';await f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{[key]:old},changes:{[key]:value}},'teacher'));assert.equal(f.records.get('schools/s/staff/t')[key],value);}const old=f.records.get('schools/s/staff/t')[key];await assert.rejects(f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{[key]:old},changes:{[key]:'Unlisted qualification'}},'teacher')),e=>e.code==='invalid-argument');assert.equal(f.records.get('schools/s/staff/t')[key],old);}});
test('legacy qualification stays intact when editing other details and can be corrected',async()=>{const f=personalFixture(),record=f.records.get('schools/s/staff/t');record.academicQualification='B.Ed (legacy)';await f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{phone:'0123'},changes:{phone:'0456'}},'teacher'));assert.equal(f.records.get('schools/s/staff/t').academicQualification,'B.Ed (legacy)');await f.handlers.updateMyStaffProfile(f.req({staffRecordId:'t',base:{academicQualification:'B.Ed (legacy)'},changes:{academicQualification:"Bachelor's Degree"}},'teacher'));assert.equal(f.records.get('schools/s/staff/t').academicQualification,"Bachelor's Degree");});


for(const [label,date,type] of [['Saturday','2026-10-17',null],['Sunday','2026-10-18',null],['holiday','2026-10-19','holiday'],['midterm','2026-10-19','midterm'],['strike','2026-10-19','strike']]){
 test('closed '+label+' accepts only confirmed pupil cleanup and remains idempotent',async()=>{
  const f=fixture(),key='c1__Term 1__2026/2027__'+date,path='schools/s/attendance/'+encodeURIComponent(key);
  const base={classId:'c1',entries:{p1:'present',p2:'absent'}};
  f.records.set(path,{classId:'c1',entries:{p1:'absent',p2:'present'},note:'keep'});
  if(type)f.records.set('schools/s/schoolCalendar/'+encodeURIComponent('Term 1__2026/2027__'+date),{type});
  f.records.delete('schools/s/students/p1');f.records.set('schools/s/deletedRecords/students__p1',{id:'p1'});
  const input={field:'attendance',key,base,value:{classId:'c1',entries:{p2:'absent'}}};
  await f.handlers.saveSchoolRecord(f.req(input,'teacher'));
  assert.deepEqual(f.records.get(path).entries,{p2:'present'});assert.equal(f.records.get(path).note,'keep');
  await f.handlers.saveSchoolRecord(f.req(input,'teacher'));assert.deepEqual(f.records.get(path).entries,{p2:'present'});
 });
}
test('closed-day cleanup cannot change surviving marks or metadata, nor add a mark',async()=>{
 for(const value of [{classId:'c1',entries:{p2:'present'}},{classId:'c1',entries:{p2:'absent',p3:'present'}},{classId:'c1',entries:{p2:'absent'},note:'changed'}]){
  const f=fixture(),key='c1__Term 1__2026/2027__2026-10-17',path='schools/s/attendance/'+encodeURIComponent(key),base={classId:'c1',entries:{p1:'present',p2:'absent'}};
  f.records.set(path,structuredClone(base));f.records.delete('schools/s/students/p1');f.records.set('schools/s/deletedRecords/students__p1',{id:'p1'});
  await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'attendance',key,base,value})),e=>e.code==='failed-precondition');assert.deepEqual(f.records.get(path),base);
 }
});
test('closed-day cleanup requires tombstone and absent pupil and cannot change staff attendance',async()=>{
 for(const scenario of ['no-marker','restored','staff']){
  const f=fixture(),key=(scenario==='staff'?'':'c1__')+'Term 1__2026/2027__2026-10-17',field=scenario==='staff'?'teacherAttendance':'attendance',path='schools/s/'+field+'/'+encodeURIComponent(key),base={entries:{p1:'present'}};
  f.records.set(path,structuredClone(base));if(scenario!=='no-marker')f.records.set('schools/s/deletedRecords/students__p1',{id:'p1'});if(scenario!=='restored')f.records.delete('schools/s/students/p1');
  await assert.rejects(f.handlers.saveSchoolRecord(f.req({field,key,base,value:{entries:{}}})),e=>e.code==='failed-precondition');assert.deepEqual(f.records.get(path),base);
 }
});
test('closed cleanup keeps class permissions and atomic failure behavior',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027__2026-10-17',path='schools/s/attendance/'+encodeURIComponent(key),base={entries:{p1:'present',p2:'absent'}};
 f.records.set(path,structuredClone(base));f.records.delete('schools/s/students/p1');f.records.set('schools/s/deletedRecords/students__p1',{id:'p1'});
 const input={field:'attendance',key,base,value:{entries:{p2:'absent'}}};f.records.get('users/teacher').assignedClassIds=[];
 await assert.rejects(f.handlers.saveSchoolRecord(f.req(input,'teacher')),e=>e.code==='permission-denied');
 f.setFail();await assert.rejects(f.handlers.saveSchoolRecord(f.req(input)),/injected/);assert.deepEqual(f.records.get(path),base);
});

test('complete parent reports require Head Teacher or explicit current class/form assignment',async()=>{
 const f=fixture();await assert.rejects(f.handlers.authorizeParentReports(f.req({classId:'c1'},'teacher')),e=>e.code==='permission-denied');
 Object.assign(f.records.get('users/teacher'),{formClassIds:['c1']});
 assert.equal((await f.handlers.authorizeParentReports(f.req({classId:'c1'},'teacher'))).authorized,true);
 for(const classId of ['c2','foreign'])await assert.rejects(f.handlers.authorizeParentReports(f.req({classId},'teacher')),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.authorizeParentReports(f.req({classId:'c1',expectedSchoolId:'other'},'teacher')),e=>e.code==='failed-precondition');
 assert.equal((await f.handlers.authorizeParentReports(f.req({classId:'c2'}))).authorized,true);
 f.records.get('users/teacher').assignedClassIds=[];await assert.rejects(f.handlers.authorizeParentReports(f.req({classId:'c1'},'teacher')),e=>e.code==='permission-denied');
 await assert.rejects(f.handlers.authorizeParentReports(f.req({classId:'c1'},'disabled')),e=>e.code==='permission-denied');
});
test('form teachers save class remarks but cannot change another subject score',async()=>{
 const f=fixture(),key='c1__Term 1__2026/2027',remarks={field:'remarks',key,base:{},value:{p1:{comment:'Keep improving'}}};
 await assert.rejects(f.handlers.saveSchoolRecord(f.req(remarks,'teacher')),e=>e.code==='permission-denied');
 f.records.get('users/teacher').formClassIds=['c1'];await f.handlers.saveSchoolRecord(f.req(remarks,'teacher'));
 assert.equal(f.records.get('schools/s/remarks/'+encodeURIComponent(key)).entries.p1.comment,'Keep improving');
 await assert.rejects(f.handlers.saveSchoolRecord(f.req({field:'grades',key,base:{},value:{p1:{science:{e:90}}}},'teacher')),e=>e.code==='permission-denied');
 await f.handlers.saveSchoolRecord(f.req({field:'grades',key,base:{},value:{p1:{math:{e:90}}}},'teacher'));
});

test('rollover rejects skipped/backward/malformed academic years without writes',async()=>{for(const toYear of ['2025/2026','2028/2029','2027/2029','bad']){const f=fixture();await assert.rejects(f.handlers.applySchoolYearChange(f.req({mode:'rollover',fromYear:'2026/2027',toYear,decisions:{p1:{decision:'repeat'}}})),e=>e.code==='invalid-argument');assert.equal(f.records.get('schools/s').profile.currentYear,'2026/2027');}});
test('rollover rejects stale placements and newly added pupils after preparation',async()=>{for(const change of ['move','add']){const f=fixture();if(change==='move')f.records.get('schools/s/students/p1').classId='c2';else f.records.set('schools/s/students/new',{id:'new',classId:'c1',isActive:true});await assert.rejects(f.handlers.applySchoolYearChange(f.req({mode:'rollover',fromYear:'2026/2027',toYear:'2027/2028',expectedRoster:{p1:'c1'},decisions:{p1:{decision:'repeat'}}})),e=>e.code==='aborted');assert.equal(f.records.get('schools/s').profile.currentYear,'2026/2027');}});
test('rollover retry cannot substitute different decisions and historical ledgers remain unchanged',async()=>{const f=fixture(),input={mode:'rollover',fromYear:'2026/2027',toYear:'2027/2028',expectedRoster:{p1:'c1'},decisions:{p1:{decision:'repeat',destinationClassId:'c2'}}};const history={'schools/s/grades/old':{entries:{p1:{math:{e:70}}}},'schools/s/attendance/old':{entries:{p1:'P'}},'schools/s/fees/item':{amount:50},'schools/s/billing/account':{balance:10}};for(const [k,v]of Object.entries(history))f.records.set(k,v);await f.handlers.applySchoolYearChange(f.req(input));await assert.rejects(f.handlers.applySchoolYearChange(f.req({...input,decisions:{p1:{decision:'graduate'}}})),e=>e.code==='already-exists');assert.equal(f.records.get('schools/s/students/p1').rolloverHistory[0].toClassId,'c1');for(const [k,v]of Object.entries(history))assert.deepEqual(f.records.get(k),v);});
test('only Head Teacher may roll over and missing reviewed roster is rejected',async()=>{const f=fixture(),input={mode:'rollover',fromYear:'2026/2027',toYear:'2027/2028',decisions:{p1:{decision:'repeat'}}};await assert.rejects(f.handlers.applySchoolYearChange(f.req(input,'teacher')),e=>e.code==='permission-denied');await assert.rejects(f.handlers.applySchoolYearChange({auth:{uid:'head'},data:input}),e=>e.code==='failed-precondition');});
test('emergency restore validates backup years and preserves pupils added after the backup',async()=>{const f=fixture(),snapshot={app:'AlatiphA SchoolHub',schoolId:'s',type:'academic-year-rollover',fromYear:'2025/2026',toYear:'2026/2027',data:{classes:[],students:[{id:'p1',name:'Pupil',classId:'c1'}],settings:{currentYear:'2025/2026',currentTerm:'Term 3',schoolName:'Test'}}};f.records.set('schools/s/students/new',{id:'new',classId:'c2'});await assert.rejects(f.handlers.applySchoolYearChange(f.req({mode:'restore',snapshot:{...snapshot,fromYear:'2020/2021'},expectedYear:'2026/2027'})),e=>e.code==='invalid-argument');await f.handlers.applySchoolYearChange(f.req({mode:'restore',snapshot,expectedYear:'2026/2027'}));assert.equal(f.records.get('schools/s').profile.currentYear,'2025/2026');assert.equal(f.records.get('schools/s/students/new').classId,'c2');f.records.get('schools/s/students/p1').name='New edit after restore';const retry=await f.handlers.applySchoolYearChange(f.req({mode:'restore',snapshot,expectedYear:'2026/2027'}));assert.equal(retry.repeated,true);assert.equal(f.records.get('schools/s/students/p1').name,'New edit after restore');});

test('term changed since preparation aborts rollover before any writes',async()=>{const f=fixture();f.records.get('schools/s').profile.currentTerm='Term 2';await assert.rejects(f.handlers.applySchoolYearChange(f.req({mode:'rollover',expectedTerm:'Term 3',fromYear:'2026/2027',toYear:'2027/2028',decisions:{p1:{decision:'repeat'}}})),e=>e.code==='aborted');assert.equal(f.records.get('schools/s').profile.currentYear,'2026/2027');});
