const {test}=require('node:test');
const assert=require('node:assert/strict');
const admin=require('../functions/node_modules/firebase-admin');
const {register}=require('../functions/safety');

class HttpsError extends Error { constructor(code,message){super(message);this.code=code;} }
test('real Firestore transactions merge independent edits and reject overlapping edits',{
 skip:!process.env.FIRESTORE_EMULATOR_HOST
},async()=>{
 const projectId='demo-schoolhub-audit';
 const app=admin.initializeApp({projectId},'entity-concurrency-'+Date.now());
 const db=app.firestore();
 try{
  const school=db.collection('schools').doc('concurrency-test');
  const user=db.collection('users').doc('concurrency-head');
  const pupil=school.collection('students').doc('p1');
  const base={id:'p1',name:'Original',classId:'c1',guardianName:'Original guardian'};
  await Promise.all([user.set({schoolId:school.id,role:'headteacher',status:'active'}),school.collection('classes').doc('c1').set({id:'c1',name:'Class 1'}),pupil.set(base)]);
  const api=register({db,admin,onCall:(_,fn)=>fn,HttpsError});
  const req=(value,original=base)=>({auth:{uid:user.id},data:{field:'students',key:'p1',base:original,value,expectedSchoolId:school.id}});
  const independent=await Promise.all([
   api.saveSchoolEntity(req({...base,name:'First device'})),
   api.saveSchoolEntity(req({...base,guardianName:'Second device'}))
  ]);
  assert.equal(independent.length,2);
  const merged=(await pupil.get()).data();
  assert.equal(merged.name,'First device');
  assert.equal(merged.guardianName,'Second device');
  const sameBase={...base,name:'First device',guardianName:'Second device'};
  const competing=await Promise.allSettled([
   api.saveSchoolEntity(req({...sameBase,name:'Third device'},sameBase)),
   api.saveSchoolEntity(req({...sameBase,name:'Fourth device'},sameBase))
  ]);
  assert.equal(competing.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(competing.filter(x=>x.status==='rejected'&&x.reason.code==='aborted').length,1);
 }finally{
  await userCleanup(db);
  await app.delete();
 }
});
async function userCleanup(db){
 const school=db.collection('schools').doc('concurrency-test');
 await Promise.allSettled([school.collection('students').doc('p1').delete(),school.collection('classes').doc('c1').delete(),db.collection('users').doc('concurrency-head').delete()]);
}
test('real Firestore image, delete and restore operations reject stale snapshots',{
 skip:!process.env.FIRESTORE_EMULATOR_HOST
},async()=>{
 const app=admin.initializeApp({projectId:'demo-schoolhub-audit'},'entity-specialists-'+Date.now());
 const db=app.firestore(),school=db.collection('schools').doc('specialist-test'),user=db.collection('users').doc('specialist-head');
 const student=school.collection('students').doc('p1'),cls=school.collection('classes').doc('c1'),marker=school.collection('deletedRecords').doc('students__p1'),staff=school.collection('staff').doc('head-staff');
 const base={id:'p1',name:'Pupil',classId:'c1'};
 try{
  await Promise.all([user.set({schoolId:school.id,role:'headteacher',status:'active'}),cls.set({id:'c1',name:'Class 1'}),student.set(base)]);
  const api=register({db,admin,onCall:(_,fn)=>fn,HttpsError}),req=data=>({auth:{uid:user.id},data:{...data,expectedSchoolId:school.id}});
  const staffBase={id:'head-staff',name:'Head',role:'Head Teacher'};
  await staff.set(staffBase);
  await api.ensureHeadStaffLink(req({record:{...staffBase,userUid:user.id},base:staffBase}));
  assert.equal((await user.get()).data().staffId,'head-staff');
  await api.updateSchoolImageReference(req({kind:'student',id:'p1',storagePath:'schools/specialist-test/student-photos/c1/p1',base:{storagePath:'',sourceUrl:''}}));
  await assert.rejects(api.deleteSchoolEntities(req({field:'classes',bases:{c1:{id:'c1',name:'Class 1'}}})),error=>error.code==='failed-precondition');
  await assert.rejects(api.deleteSchoolEntities(req({field:'students',bases:{p1:base}})),error=>error.code==='aborted');
  assert.equal((await student.get()).exists,true);
  const current=(await student.get()).data();delete current.updatedAt;
  const deleted=await api.deleteSchoolEntities(req({field:'students',bases:{p1:current}}));
  assert.equal(deleted.deleted,1);assert.equal((await student.get()).exists,false);assert.equal((await marker.get()).exists,true);
  const restored=await api.restoreSchoolEntities(req({field:'students',records:[current]}));
  assert.equal(restored.restored,1);assert.equal((await marker.get()).exists,false);
  assert.equal((await student.get()).data().photoStoragePath,'schools/specialist-test/student-photos/c1/p1');
 }finally{
  await Promise.allSettled([student.delete(),cls.delete(),marker.delete(),staff.delete(),user.delete()]);
  await app.delete();
 }
});
