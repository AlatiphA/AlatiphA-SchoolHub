const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {initializeTestEnvironment, assertFails, assertSucceeds} = require('@firebase/rules-unit-testing');
const {doc, setDoc} = require('firebase/firestore');
const {ref, uploadBytes, getBytes, getMetadata, listAll, deleteObject} = require('firebase/storage');

let env;
const png = new Uint8Array([137,80,78,71,13,10,26,10]);
const image = {contentType:'image/png'};
const path = (kind, name) => `schools/s/${kind}/${name}`;
const storage = uid => env.authenticatedContext(uid).storage();

before(async () => {
  env = await initializeTestEnvironment({projectId:'demo-schoolhub-audit',
    firestore:{rules:readFileSync('firestore.rules','utf8')},
    storage:{rules:readFileSync('storage.rules','utf8')}});
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    for (const [name, value] of Object.entries({
      head:{schoolId:'s',role:'headteacher',status:'active'},
      teacher:{schoolId:'s',role:'teacher',status:'active',assignedClassIds:['c1']},
      newTeacher:{schoolId:'s',role:'teacher',status:'active',assignedClassIds:['c2']},
      parent:{schoolId:'s',role:'parent',status:'active'},
      disabled:{schoolId:'s',role:'teacher',status:'disabled',assignedClassIds:['c1']},
      suspended:{schoolId:'s',role:'headteacher',status:'active',ownerSchoolAccess:{schoolId:'s',status:'suspended'}},
      outsider:{schoolId:'other',role:'headteacher',status:'active'}
    })) await setDoc(doc(db,`users/${name}`),value);
    for (const [id, classId] of [['p1','c1'],['p2','c2'],['moved','c2']])
      await setDoc(doc(db,`schools/s/students/${id}`),{id,classId});
    for (const object of [path('student-photos','c1/p1'),path('student-photos','c1/moved'),
      path('student-photos','c1/orphan'),path('logos','school-logo'),path('signatures','staff1'),
      path('private-ledger','secret')]) await uploadBytes(ref(context.storage(),object),png,image);
    await uploadBytes(ref(context.storage(),path('published-reports','p1/report.pdf')),
      new Uint8Array([37,80,68,70]),{contentType:'application/pdf'});
  });
});
after(async () => {if (env) await env.cleanup();});

test('photo get follows the current pupil class even when the binary has an old path', async () => {
  await assertSucceeds(getBytes(ref(storage('teacher'),path('student-photos','c1/p1'))));
  await assertFails(getBytes(ref(storage('teacher'),path('student-photos','c1/moved'))));
  await assertSucceeds(getBytes(ref(storage('newTeacher'),path('student-photos','c1/moved'))));
  await assertSucceeds(getMetadata(ref(storage('newTeacher'),path('student-photos','c1/moved'))));
  for (const uid of ['parent','disabled','suspended','outsider'])
    await assertFails(getBytes(ref(storage(uid),path('student-photos','c1/p1'))));
});

test('photo folder listing does not disclose moved or orphan pupil names to a teacher', async () => {
  await assertFails(listAll(ref(storage('teacher'),path('student-photos','c1'))));
  await assertSucceeds(listAll(ref(storage('head'),path('student-photos','c1'))));
});

test('student photo writes require an existing pupil in an assigned current class', async () => {
  await assertSucceeds(uploadBytes(ref(storage('teacher'),path('student-photos','c1/p1')),png,image));
  await assertFails(uploadBytes(ref(storage('teacher'),path('student-photos','c1/orphan2')),png,image));
  await assertFails(uploadBytes(ref(storage('teacher'),path('student-photos','c1/moved')),png,image));
  await assertFails(uploadBytes(ref(storage('newTeacher'),path('student-photos','c1/orphan2')),png,image));
  await assertFails(uploadBytes(ref(storage('head'),path('student-photos','c1/orphan2')),png,image));
  await assertFails(deleteObject(ref(storage('teacher'),path('student-photos','c1/orphan'))));
  await assertSucceeds(deleteObject(ref(storage('head'),path('student-photos','c1/orphan'))));
});

test('school logos and staff signatures allow school staff reads and head image writes only', async () => {
  for (const kind of ['logos','signatures']) {
    const name=kind==='logos'?'school-logo':'staff1';
    await assertSucceeds(getBytes(ref(storage('teacher'),path(kind,name))));
    await assertFails(getBytes(ref(storage('parent'),path(kind,name))));
    await assertFails(getBytes(ref(storage('outsider'),path(kind,name))));
    await assertFails(uploadBytes(ref(storage('teacher'),path(kind,name)),png,image));
    await assertSucceeds(uploadBytes(ref(storage('head'),path(kind,name)),png,image));
  }
  await assertFails(getBytes(ref(storage('teacher'),path('private-ledger','secret'))));
  await assertFails(getBytes(ref(storage('parent'),path('private-ledger','secret'))));
  await assertFails(listAll(ref(storage('teacher'),path('signatures',''))));
  await assertSucceeds(listAll(ref(storage('head'),path('signatures',''))));
});

test('client image uploads reject non-images and oversized images', async () => {
  await assertFails(uploadBytes(ref(storage('head'),path('logos','wrong-type')),png,{contentType:'application/pdf'}));
  await assertFails(uploadBytes(ref(storage('head'),path('logos','too-large')),new Uint8Array(10*1024*1024),image));
  await assertFails(uploadBytes(ref(storage('teacher'),path('student-photos','c1/p1')),png,{contentType:'application/pdf'}));
});

test('complete school archive upload is head-only while server backup files stay private', async () => {
  const archive=path('backup-uploads','head_archive.json.gz');
  await assertSucceeds(uploadBytes(ref(storage('head'),archive),new Uint8Array([31,139,8,0]),{contentType:'application/gzip'}));
  await assertSucceeds(getBytes(ref(storage('head'),archive)));
  for (const uid of ['teacher','parent','disabled','suspended','outsider']) await assertFails(getBytes(ref(storage(uid),archive)));
  await assertFails(uploadBytes(ref(storage('teacher'),path('backup-uploads','teacher_archive.json.gz')),png));
  await assertFails(getBytes(ref(storage('head'),path('backups','saved.json.gz'))));
  await assertFails(deleteObject(ref(storage('teacher'),archive)));
});

test('published report PDFs stay behind server-mediated report access', async () => {
  const report=path('published-reports','p1/report.pdf');
  for (const uid of ['head','teacher','parent','disabled','outsider']) {
    await assertFails(getBytes(ref(storage(uid),report)));
    await assertFails(uploadBytes(ref(storage(uid),report),png,{contentType:'application/pdf'}));
  }
});

test('reserved admissions documents reject client reads, listings and uploads', async () => {
  const object=path('admission-documents','application-one/original.pdf');
  await env.withSecurityRulesDisabled(ctx=>uploadBytes(ref(ctx.storage(),object),new Uint8Array([37,80,68,70]),{contentType:'application/pdf'}));
  for(const uid of ['head','teacher','parent','disabled','outsider']){
    const client=storage(uid);
    await assertFails(getBytes(ref(client,object)));
    await assertFails(listAll(ref(client,path('admission-documents','application-one'))));
    await assertFails(uploadBytes(ref(client,object),png,{contentType:'application/pdf'}));
    await assertFails(deleteObject(ref(client,object)));
  }
});
