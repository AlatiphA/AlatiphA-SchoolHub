const {test}=require('node:test');const assert=require('node:assert/strict');
const {register}=require('./teacher-lifecycle');
class HttpsError extends Error{constructor(code,message){super(message);this.code=code;}}
function fixture(){
 const records=new Map([
 ['users/head',{schoolId:'s',role:'headteacher',status:'active'}],
 ['users/teacher',{schoolId:'s',role:'teacher',status:'active',assignedClassIds:['c1'],assignedSubjectIds:['math']}],
 ['users/disabled',{schoolId:'s',role:'teacher',status:'disabled'}],
 ['schools/s',{profile:{schoolName:'Test',currentYear:'2026/2027',currentTerm:'Term 3'}}],
 ['schools/s/classes/c1',{name:'Class 1'}],['schools/s/classes/c2',{name:'Class 2'}],
 ['schools/s/students/p1',{id:'p1',name:'Pupil',classId:'c1',isActive:true}],
 ['schools/s/subjects/math',{name:'Math'}],
 ['schools/s/staff/h',{name:'Head',role:'headteacher',bankAccount:'SECRET',ghanaCard:'SECRET'}]
 ]);let failCommit=false;
 const ref=path=>({path,get:()=>get({path}),collection:name=>ref(path+'/'+name),doc:id=>ref(path+'/'+id),where:(field,op,value)=>({...ref(path),filter:[field,value]})});
 const get=async r=>{
  if(r.path.split('/').length%2===1){const docs=[...records].filter(([k])=>k.startsWith(r.path+'/')&&k.split('/').length===r.path.split('/').length+1).filter(([,v])=>!r.filter||v[r.filter[0]]===r.filter[1]).map(([k,v])=>({id:k.split('/').at(-1),data:()=>structuredClone(v)}));return {docs};}
  return {exists:records.has(r.path),data:()=>structuredClone(records.get(r.path))};
 };
 const db={collection:ref,runTransaction:async fn=>{const writes=[];const tx={get,set:(r,v)=>writes.push(['set',r.path,v]),create:(r,v)=>{if(records.has(r.path))throw Error('already exists');writes.push(['set',r.path,v]);},update:(r,v)=>writes.push(['set',r.path,{...records.get(r.path),...v}]),delete:r=>writes.push(['delete',r.path])};const result=await fn(tx);if(failCommit)throw Error('injected commit failure');writes.forEach(([op,k,v])=>{if(op==='delete')records.delete(k);else records.set(k,v);});return result;}};
 const firestore={FieldValue:{serverTimestamp:()=>123}};
 const authVerified=new Map(),authCreated=new Map();
 const handlers=register({db,onCall:(_,fn)=>fn,HttpsError,admin:{firestore,auth:()=>({
  getUser:async uid=>({uid,email:records.get('users/'+uid)?.email||'',emailVerified:authVerified.get(uid)!==false,disabled:false}),
  createUser:async data=>{if([...authCreated.values()].some(user=>user.email===data.email)||[...records].some(([key,user])=>key.startsWith('users/')&&user.email===data.email)){const error=Error('Email exists');error.code='auth/email-already-exists';throw error;}const uid='created-'+(authCreated.size+1);authCreated.set(uid,data);return {uid};},
  deleteUser:async uid=>{authCreated.delete(uid);}
 })}});
 return {records,handlers,authCreated,setVerified:(uid,v)=>authVerified.set(uid,v),setFail:()=>failCommit=true,req:(data,uid='head',verified=true)=>({auth:{uid,token:{email_verified:verified}},data})};
}
const save={action:'save',teacherUid:'teacher',name:'Ibrahim',assignedClassIds:['c1'],assignedSubjectIds:['math']};
const staffRecords=f=>[...f.records].filter(([k])=>k.startsWith('schools/s/staff/')&&k!=='schools/s/staff/h');
test('only a linked Assistant Head Teacher can receive delegated staff attendance access',async()=>{
 const f=fixture(),call=data=>f.handlers.manageTeacherLifecycle(f.req(data));
 f.records.set('schools/s/staff/assistant',{name:'Assistant',role:'Assistant Head Teacher'});
 await call({...save,staffId:'assistant',assignedClassIds:[],assignedSubjectIds:[],canMarkStaffAttendance:true});
 assert.equal(f.records.get('users/teacher').canMarkStaffAttendance,true);
 await call({...save,staffId:'assistant',assignedClassIds:[],assignedSubjectIds:[],canMarkStaffAttendance:false,canCollectFees:true});
 assert.equal(f.records.get('users/teacher').canMarkStaffAttendance,false);
 await call({...save,staffId:'assistant',assignedClassIds:[],assignedSubjectIds:[],canMarkStaffAttendance:true});
 await call({action:'unlink',teacherUid:'teacher'});
 assert.equal(f.records.get('users/teacher').canMarkStaffAttendance,false);
 const g=fixture();g.records.set('schools/s/staff/cashier',{name:'Cashier',role:'Cashier'});
 await assert.rejects(g.handlers.manageTeacherLifecycle(g.req({...save,staffId:'cashier',assignedClassIds:[],assignedSubjectIds:[],canMarkStaffAttendance:true})),e=>e.code==='failed-precondition');
 assert.equal(g.records.get('users/teacher').canMarkStaffAttendance,undefined);
});
test('Head Teacher creates one teacher login linked to existing Staff; password is returned once and never stored',async()=>{
 const f=fixture();f.records.set('schools/s/staff/new',{name:'Ama Teacher',email:'ama@example.test',role:'Teacher'});
 const result=await f.handlers.provisionTeacherAccount(f.req({staffId:'new',expectedSchoolId:'s'}));
 assert.equal(result.email,'ama@example.test');assert(result.temporaryPassword.length>=20);
 assert.equal(f.authCreated.get(result.uid).password,result.temporaryPassword);
 assert.equal(f.authCreated.get(result.uid).emailVerified,false);
 const member=f.records.get('users/'+result.uid);
 assert.equal(member.status,'pending');assert.equal(member.staffId,'new');assert.deepEqual(member.assignedClassIds,[]);
 assert.equal(member.temporaryPassword,undefined);
 assert.equal(f.records.get('schools/s/staff/new').userUid,result.uid);
 await assert.rejects(f.handlers.provisionTeacherAccount(f.req({staffId:'new',expectedSchoolId:'s'})),e=>e.code==='already-exists');
 f.setVerified(result.uid,false);
 await assert.rejects(f.handlers.activateProvisionedTeacher(f.req({},result.uid,false)),e=>e.code==='failed-precondition');
 assert.equal(member.status,'pending');
 f.setVerified(result.uid,true);
 assert.equal((await f.handlers.activateProvisionedTeacher(f.req({},result.uid))).status,'active');
 assert.equal(f.records.get('users/'+result.uid).status,'active');
});
test('teacher login provisioning includes teaching Staff roles and excludes support roles',async()=>{
 for(const role of ['Teacher','Head Teacher','Assistant Head Teacher']){
  const f=fixture();f.records.set('schools/s/staff/new',{name:'Teaching Staff',email:'person@example.test',role});
  const result=await f.handlers.provisionTeacherAccount(f.req({staffId:'new',expectedSchoolId:'s'}));
  assert.equal(f.records.get('users/'+result.uid).role,'teacher');
  assert.equal(f.records.get('schools/s/staff/new').role,role);
 }
 for(const role of ['Other','Security','Support Staff','']){
  const f=fixture();f.records.set('schools/s/staff/new',{name:'Non-teaching Staff',email:'person@example.test',role});
  await assert.rejects(f.handlers.provisionTeacherAccount(f.req({staffId:'new',expectedSchoolId:'s'})),error=>error.code==='failed-precondition');
  assert.equal(f.authCreated.size,0);
 }
});
test('current Head Teacher Staff record cannot receive a duplicate teacher login',async()=>{
 const f=fixture();f.records.get('users/head').staffId='h';f.records.get('users/head').email='head@example.test';
 f.records.get('schools/s/staff/h').email='head@example.test';
 await assert.rejects(f.handlers.provisionTeacherAccount(f.req({staffId:'h',expectedSchoolId:'s'})),error=>error.code==='already-exists');
 assert.equal(f.authCreated.size,0);
});
test('Teacher provisioning refuses another role, wrong school, missing email and existing login',async()=>{
 const f=fixture();f.records.set('schools/s/staff/new',{name:'Ama Teacher',email:'ama@example.test',role:'Teacher'});
 for(const request of [{data:{staffId:'new',expectedSchoolId:'s'},uid:'teacher'},{data:{staffId:'new',expectedSchoolId:'other'},uid:'head'}])await assert.rejects(f.handlers.provisionTeacherAccount(f.req(request.data,request.uid)));
 f.records.get('schools/s/staff/new').email='';
 await assert.rejects(f.handlers.provisionTeacherAccount(f.req({staffId:'new',expectedSchoolId:'s'})),e=>e.code==='failed-precondition');
 f.records.get('schools/s/staff/new').email='teacher@example.test';
 f.records.get('users/teacher').email='teacher@example.test';
 await assert.rejects(f.handlers.provisionTeacherAccount(f.req({staffId:'new',expectedSchoolId:'s'})),e=>e.code==='already-exists');
 assert.equal(f.authCreated.size,0);
});
test('Teacher provisioning removes a newly created Auth login if school linking fails',async()=>{
 const f=fixture();f.records.set('schools/s/staff/new',{name:'Ama Teacher',email:'ama@example.test',role:'Teacher'});f.setFail();
 await assert.rejects(f.handlers.provisionTeacherAccount(f.req({staffId:'new',expectedSchoolId:'s'})),/injected/);
 assert.equal(f.authCreated.size,0);assert.equal(f.records.get('schools/s/staff/new').userUid,undefined);
});
test('pending approval, unlink, relink, disable and reactivation retain exactly one Staff record',async()=>{
 const f=fixture();f.records.set('users/teacher',{schoolId:'s',role:'teacher',status:'pending',email:'ibrahim@example.test'});
 assert.equal(staffRecords(f).length,0);const call=d=>f.handlers.manageTeacherLifecycle(f.req(d));
 const first=await call(save);await call({action:'unlink',teacherUid:'teacher'});
 assert.equal(f.records.get('schools/s/staff/'+first.staffId).userUid,'');
 // Changing the contact email does not lose the retained recovery link.
 f.records.get('schools/s/staff/'+first.staffId).email='other@example.test';
 const relink=await call(save);assert.equal(relink.staffId,first.staffId);
 await call({action:'disable',teacherUid:'teacher'});await call(save);assert.equal(f.records.get('users/teacher').status,'disabled');
 await call({action:'reactivate',teacherUid:'teacher'});
 f.records.get('schools/s/staff/'+first.staffId).phone='012345';await call(save);
 assert.equal(staffRecords(f).length,1);assert.equal(staffRecords(f)[0][1].phone,'012345');assert.equal(f.records.get('users/teacher').staffId,first.staffId);
});
test('email matching prefers existing staff; similar names require explicit review and cannot steal a link',async()=>{
 const f=fixture();f.records.get('users/teacher').email=' EXACT@example.test ';
 f.records.set('schools/s/staff/existing',{name:'Ibrahim',email:'exact@example.test',role:'Teacher',phone:'kept'});
 const result=await f.handlers.manageTeacherLifecycle(f.req(save));assert.equal(result.staffId,'existing');
 f.records.set('users/other',{schoolId:'s',role:'teacher',status:'pending',email:'other@example.test'});
 await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...save,teacherUid:'other'})),/similar Staff name/);
 await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...save,teacherUid:'other',staffId:'existing'})),/another account/);
});
test('teacher assignment cannot link support Staff, including an existing or email-matched link',async()=>{
 for(const mode of ['selected','linked','email']){
  const f=fixture(),staff={name:'School Security',email:'security@example.test',role:'Security'};
  if(mode==='linked'){staff.userUid='teacher';f.records.get('users/teacher').staffId='security';}
  if(mode==='email')f.records.get('users/teacher').email=staff.email;
  f.records.set('schools/s/staff/security',staff);
  const before=structuredClone([...f.records]);
  await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...save,...(mode==='selected'?{staffId:'security'}:{})})),error=>error.code==='failed-precondition');
  assert.deepEqual([...f.records],before);
 }
});
test('removal clears membership atomically and preserves school history; rejoin relinks',async()=>{
 const f=fixture(),call=d=>f.handlers.manageTeacherLifecycle(f.req(d));const first=await call(save);
 f.records.set('schools/s/grades/history',{teacher:'teacher',score:80});f.records.set('schools/s/teacherAttendance/history',{entries:{[first.staffId]:'P'}});
 const before=structuredClone([...f.records]);const failed=fixture();failed.setFail();await assert.rejects(failed.handlers.manageTeacherLifecycle(failed.req(save)),/injected/);assert.equal(staffRecords(failed).length,0);
 await call({action:'remove',teacherUid:'teacher'});const u=f.records.get('users/teacher');assert.equal(u.status,'removed');assert.equal(u.schoolId,undefined);assert.equal(u.staffId,undefined);assert.equal(u.role,undefined);assert.deepEqual(u.assignedClassIds,[]);
 assert.equal(f.records.get('schools/s/grades/history').score,80);assert.equal(f.records.get('schools/s/teacherAttendance/history').entries[first.staffId],'P');assert.equal(staffRecords(f).length,1);
 await assert.rejects(f.handlers.getTeacherHomeSummary(f.req({},'teacher')),e=>e.code==='permission-denied');
 f.records.set('users/teacher',{schoolId:'s',role:'teacher',status:'pending'});assert.equal((await call(save)).staffId,first.staffId);assert.equal(staffRecords(f).length,1);
});
test('teacher Home counts unique active peer accounts sharing an assigned class',async()=>{
 const f=fixture();f.records.set('users/peer',{schoolId:'s',role:'teacher',status:'active',assignedClassIds:['c1','c2']});f.records.set('users/pending',{schoolId:'s',role:'teacher',status:'pending',assignedClassIds:['c1']});f.records.set('users/elsewhere',{schoolId:'other',role:'teacher',status:'active',assignedClassIds:['c1']});
 assert.deepEqual(await f.handlers.getTeacherHomeSummary(f.req({},'teacher')),{teachers:2});
 await assert.rejects(f.handlers.manageTeacherLifecycle(f.req(save,'teacher')),e=>e.code==='permission-denied');
});
test('Head Teacher grants and revokes fee collection without changing teacher role',async()=>{
 const f=fixture(),call=data=>f.handlers.manageTeacherLifecycle(f.req(data));
 await call({...save,canCollectFees:true});
 assert.equal(f.records.get('users/teacher').role,'teacher');
 assert.equal(f.records.get('users/teacher').canCollectFees,true);
 await call({...save,canCollectFees:false});
 assert.equal(f.records.get('users/teacher').canCollectFees,false);
 await assert.rejects(call({...save,canCollectFees:'yes'}),error=>error.code==='invalid-argument');
 await call({...save,canCollectFees:true});await call({action:'remove',teacherUid:'teacher'});
 assert.equal(f.records.get('users/teacher').canCollectFees,false);
 assert.equal([...f.records].filter(([path,value])=>path.startsWith('schools/s/activity/')&&value.canCollectFees===true).length,2);
});
test('cashier-only account needs no class but cannot lose its only access on update',async()=>{
 const f=fixture(),cashier={...save,assignedClassIds:[],assignedSubjectIds:[],canCollectFees:true};
 await f.handlers.manageTeacherLifecycle(f.req(cashier));
 assert.deepEqual(f.records.get('users/teacher').assignedClassIds,[]);
 assert.equal(f.records.get('users/teacher').canCollectFees,true);
 await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...cashier,canCollectFees:false})),error=>error.code==='invalid-argument');
 await f.handlers.manageTeacherLifecycle(f.req({action:'disable',teacherUid:'teacher'}));
 await f.handlers.manageTeacherLifecycle(f.req({action:'reactivate',teacherUid:'teacher'}));
 assert.equal(f.records.get('users/teacher').status,'active');
});

test('removing a teacher retires owned verification reservations without touching other accounts',async()=>{const f=fixture();f.records.get('users/teacher').email='teacher@example.test';f.records.set('schools/s/identityEmails/current',{uid:'teacher',email:'teacher@example.test'});f.records.set('schools/s/identityEmails/pending',{uid:'teacher',email:'future@example.test',status:'email-change-reserved'});f.records.set('schools/s/identityEmails/other',{uid:'other',email:'other@example.test'});await f.handlers.manageTeacherLifecycle(f.req({action:'remove',teacherUid:'teacher'}));assert(!f.records.has('schools/s/identityEmails/current'));assert(!f.records.has('schools/s/identityEmails/pending'));assert(f.records.has('schools/s/identityEmails/other'));});
test('unverified signup identities cannot join even when client claims verification',async()=>{const f=fixture();f.records.set('joinCodes/VERIFY1',{schoolId:'s'});const before=structuredClone([...f.records]);for(const token of [{email:'fake@example.test'},{email:'fake@example.test',email_verified:false}])await assert.rejects(f.handlers.joinSchoolWithCodeSafe({auth:{uid:'new',token},data:{code:'VERIFY1',emailVerified:true}}),e=>e.code==='failed-precondition');assert.deepEqual([...f.records],before);const result=await f.handlers.joinSchoolWithCodeSafe({auth:{uid:'new',token:{email:'real@example.test',email_verified:true}},data:{code:'VERIFY1'}});assert.equal(result.status,'pending');});
test('pending approval uses Auth email verification while existing active members retain update access',async()=>{const f=fixture();f.records.set('users/teacher',{schoolId:'s',role:'teacher',status:'pending',email:'teacher@example.test'});f.setVerified('teacher',false);const before=structuredClone([...f.records]);await assert.rejects(f.handlers.manageTeacherLifecycle(f.req(save)),e=>e.code==='failed-precondition');assert.deepEqual([...f.records],before);f.setVerified('teacher',true);await f.handlers.manageTeacherLifecycle(f.req(save));f.setVerified('teacher',false);await f.handlers.manageTeacherLifecycle(f.req({...save,name:'Legacy active member'}));assert.equal(f.records.get('users/teacher').status,'active');});

test('missing cloud class or subject aborts approval without creating Staff or changing membership',async()=>{
 for(const [field,id] of [['classes','c1'],['subjects','math']]){
  const f=fixture();f.records.get('users/teacher').status='pending';f.records.delete(`schools/s/${field}/${id}`);const before=structuredClone([...f.records]);
  await assert.rejects(f.handlers.manageTeacherLifecycle(f.req(save)),e=>e.code==='failed-precondition'&&e.message.includes(field==='classes'?'class':'subject'));
  assert.deepEqual([...f.records],before);
  f.records.set(`schools/s/${field}/${id}`,{name:'Now synced'});
  const result=await f.handlers.manageTeacherLifecycle(f.req(save));assert.equal(result.status,'active');
  const retried=await f.handlers.manageTeacherLifecycle(f.req(save));assert.equal(retried.staffId,result.staffId);assert.equal(staffRecords(f).length,1);
 }
});
test('duplicate assignment IDs are saved once and invalid IDs cannot address other documents',async()=>{
 const f=fixture();await f.handlers.manageTeacherLifecycle(f.req({...save,assignedClassIds:['c1','c1'],assignedSubjectIds:['math','math']}));assert.deepEqual(f.records.get('users/teacher').assignedClassIds,['c1']);
 for(const value of ['../other','',null])await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...save,assignedClassIds:[value]})),e=>e.code==='invalid-argument');
});

const recoverMath={...save,expectedSchoolId:'s',confirmLocalSubjects:true,localSubjects:[{id:'math',name:'Mathematics',order:2}]};
test('confirmed local subject and pending teacher approval commit together and retries reuse the link',async()=>{const f=fixture();f.records.delete('schools/s/subjects/math');f.records.get('users/teacher').status='pending';const first=await f.handlers.manageTeacherLifecycle(f.req(recoverMath));assert.equal(first.status,'active');assert.deepEqual(f.records.get('schools/s/subjects/math'),{id:'math',name:'Mathematics',order:2});await f.handlers.manageTeacherLifecycle(f.req(recoverMath));assert.equal(staffRecords(f).length,1);});
test('subject recovery requires confirmation and a valid selected name',async()=>{for(const payload of [{...recoverMath,confirmLocalSubjects:false},{...recoverMath,localSubjects:[]},{...recoverMath,localSubjects:[{id:'math',name:' '}]},{...recoverMath,localSubjects:[{id:'unselected',name:'Mathematics'}]}]){const f=fixture();f.records.delete('schools/s/subjects/math');const before=structuredClone([...f.records]);await assert.rejects(f.handlers.manageTeacherLifecycle(f.req(payload)));assert.deepEqual([...f.records],before);}});
test('recovery refuses a deleted subject and does not resurrect its data',async()=>{const f=fixture();f.records.delete('schools/s/subjects/math');f.records.set('schools/s/deletedRecords/subjects__math',{version:'deleted'});const before=structuredClone([...f.records]);await assert.rejects(f.handlers.manageTeacherLifecycle(f.req(recoverMath)),/was deleted/);assert.deepEqual([...f.records],before);});
test('matching saved subject names reuse the authoritative ID without duplicates or overwrite',async()=>{const f=fixture();f.records.delete('schools/s/subjects/math');f.records.set('schools/s/subjects/canonical',{id:'canonical',name:'  MATHEMATICS ',order:6,extra:'kept'});await f.handlers.manageTeacherLifecycle(f.req(recoverMath));assert.deepEqual(f.records.get('users/teacher').assignedSubjectIds,['canonical']);assert(!f.records.has('schools/s/subjects/math'));assert.equal(f.records.get('schools/s/subjects/canonical').extra,'kept');});
test('ambiguous saved subject names fail closed without any writes',async()=>{const f=fixture();f.records.delete('schools/s/subjects/math');for(const id of ['one','two'])f.records.set('schools/s/subjects/'+id,{name:'Mathematics'});const before=structuredClone([...f.records]);await assert.rejects(f.handlers.manageTeacherLifecycle(f.req(recoverMath)),/Several saved subjects/);assert.deepEqual([...f.records],before);});
test('subject recovery retains atomic rollback and does not run for a different school or teacher caller',async()=>{for(const mode of ['commit','school','role']){const f=fixture();f.records.delete('schools/s/subjects/math');const before=structuredClone([...f.records]);if(mode==='commit')f.setFail();await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...recoverMath,...(mode==='school'?{expectedSchoolId:'other'}:{})},mode==='role'?'teacher':'head')));assert.deepEqual([...f.records],before);}});
test('recovery saves only selected subjects and preserves existing subject fields',async()=>{const f=fixture();f.records.delete('schools/s/subjects/math');await f.handlers.manageTeacherLifecycle(f.req({...recoverMath,localSubjects:[...recoverMath.localSubjects,{id:'extra',name:'Extra'}]}));assert(!f.records.has('schools/s/subjects/extra'));const before=structuredClone(f.records.get('schools/s/subjects/math'));await f.handlers.manageTeacherLifecycle(f.req({...recoverMath,localSubjects:[{id:'math',name:'Wrong name'}]}));assert.deepEqual(f.records.get('schools/s/subjects/math'),before);});

test('form teacher assignment is explicit and never expands subject editing assignments',async()=>{
 const f=fixture();await f.handlers.manageTeacherLifecycle(f.req({...save,formClassIds:['c1']}));
 let u=f.records.get('users/teacher');assert.deepEqual(u.formClassIds,['c1']);assert.deepEqual(u.assignedSubjectIds,['math']);
 // Old clients preserve a valid assignment, but removing a class removes its form responsibility.
 await f.handlers.manageTeacherLifecycle(f.req(save));assert.deepEqual(f.records.get('users/teacher').formClassIds,['c1']);
 await f.handlers.manageTeacherLifecycle(f.req({...save,assignedClassIds:['c2']}));assert.deepEqual(f.records.get('users/teacher').formClassIds,[]);
 await f.handlers.manageTeacherLifecycle(f.req({...save,formClassIds:[]}));assert.deepEqual(f.records.get('users/teacher').formClassIds,[]);
});
test('invalid or unauthorized form assignments are atomic and removals clear report access',async()=>{
 for(const formClassIds of [['c2'],['foreign'],['c1',5],'c1']){const f=fixture(),before=structuredClone([...f.records]);await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...save,formClassIds})),e=>e.code==='invalid-argument');assert.deepEqual([...f.records],before);}
 const f=fixture();await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({...save,formClassIds:['c1']},'teacher')),e=>e.code==='permission-denied');
 await f.handlers.manageTeacherLifecycle(f.req({...save,formClassIds:['c1']}));await f.handlers.manageTeacherLifecycle(f.req({action:'remove',teacherUid:'teacher'}));assert.deepEqual(f.records.get('users/teacher').formClassIds,[]);
});

test('Head Teachers cannot orphan an owner-restricted account or modify membership during an unfinished sign-in update',async()=>{for(const ownerAccess of [{status:'disabled'},{status:'suspended'},{status:'disabled',authPending:true}]){const f=fixture();f.records.get('users/teacher').ownerAccess=ownerAccess;await assert.rejects(f.handlers.manageTeacherLifecycle(f.req({action:'remove',teacherUid:'teacher'})),e=>e.code==='failed-precondition');assert.equal(f.records.get('users/teacher').schoolId,'s');}});
