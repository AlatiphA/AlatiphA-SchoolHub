'use strict';
const crypto=require('node:crypto');
// Server-side validation shared by callable handlers and regression tests.
const equal = (a,b) => {
  if(a===b)return true;
  if(a===null || b===null || typeof a!=='object' || typeof b!=='object')return false;
  if(Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length && keys.every(key=>Object.hasOwn(b,key) && equal(a[key],b[key]));
};
const StaffQualifications=require('./staff-qualifications');
const {activeAttendanceDate}=require('./attendance-date');
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const badKey = k => ['__proto__','prototype','constructor'].includes(k);
const teachingStaffRole = role => ['teacher','headteacher','assistantheadteacher'].includes(String(role||'').toLowerCase().replace(/\s+/g,''));
function mergeEdit(base, desired, remote, validate, path=[]) {
  if (equal(base, desired)) return remote;
  if (object(desired) && (base === undefined || base === null || object(base))) {
    if (remote != null && !object(remote)) throw new Error('conflict');
    const result = {...(remote || {})};
    for (const key of new Set([...Object.keys(base || {}), ...Object.keys(desired)])) {
      if (badKey(key)) throw new Error('invalid-field');
      const value = mergeEdit(base?.[key], desired[key], remote?.[key], validate, path.concat(key));
      if (value === undefined) delete result[key]; else result[key] = value;
    }
    return result;
  }
  validate(path, desired);
  if (!equal(remote, base) && !equal(remote, desired)) throw new Error('conflict');
  return desired;
}
function reportStaff(record,id) {
  const out={id};
  for(const key of ['name','role','signatureUrl','signatureStoragePath','isActive'])
    if(record[key]!==undefined)out[key]=record[key];
  return out;
}
function archiveParts(snapshot) {
  const bytes=Buffer.from(JSON.stringify(snapshot));
  if(bytes.length>6*1024*1024)throw new Error('Snapshot exceeds the safe atomic size. Export a backup and contact support.');
  const chunks=[];
  for(let i=0;i<bytes.length;i+=180000)chunks.push(bytes.subarray(i,i+180000).toString('base64'));
  return chunks;
}
function rolloverStudent(student, decision, fromYear,toYear,now) {
  if(!decision || student.isActive===false)return student;
  const next={...student,classHistory:{...(student.classHistory||{}),[fromYear]:student.classId},rolloverHistory:[...(student.rolloverHistory||[]),{fromYear,toYear,decision:decision.decision,fromClassId:student.classId,toClassId:decision.decision==='promote'?decision.destinationClassId:decision.decision==='repeat'?student.classId:'',at:now}]};
  if(decision.decision==='promote'){next.classId=decision.destinationClassId;next.isActive=true;next.enrollmentStatus='active';}
  else if(decision.decision==='repeat'){next.isActive=true;next.enrollmentStatus='active';}
  else if(decision.decision==='graduate'){next.isActive=false;next.enrollmentStatus='graduated';next.completedYear=fromYear;}
  else if(decision.decision==='leave'){next.isActive=false;next.enrollmentStatus='left';next.leftYear=fromYear;}
  else throw new Error('Invalid rollover decision.');
  return next;
}
function register({onCall,HttpsError,db,admin}) {
 const fail=(code,message)=>{throw new HttpsError(code,message);};
 const callable=fn=>onCall({region:'us-central1',invoker:'public',timeoutSeconds:120,memory:'512MiB'},fn);
 async function member(tx,request,head=false){
  if(!request.auth)fail('unauthenticated','Sign in first.');
  const snap=await tx.get(db.collection('users').doc(request.auth.uid));const u=snap.data();
  if(!u||u.status!=='active'||!u.schoolId||!['headteacher','teacher'].includes(u.role)||(head&&u.role!=='headteacher'))fail('permission-denied','Active school access required.');
  if(request.data?.expectedSchoolId!==undefined&&request.data.expectedSchoolId!==u.schoolId)fail('failed-precondition','The school for this pending save has changed.');
  return u;
 }
 async function canMarkStaffAttendance(tx,u,uid,school){
  if(u.role==='headteacher')return true;
  if(u.role!=='teacher'||u.canMarkStaffAttendance!==true||!u.staffId)return false;
  const staff=(await tx.get(school.collection('staff').doc(u.staffId))).data();
  return staff?.userUid===uid&&String(staff.role||'').trim().toLowerCase()==='assistant head teacher';
 }
 const exports={};
 exports.migrateSchoolLegacy=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request,true), school=db.collection('schools').doc(u.schoolId);
  const current=await tx.get(school), data=current.data()||{};
  if(Number(data.schemaVersion||0)>=4)return {migrated:false};
  const arrays=['students','classes','subjects','staff'], keyed=['grades','attendance','teacherAttendance','schoolCalendar','remarks'];
  const planned=[];
  for(const name of arrays)for(const value of (Array.isArray(data[name])?data[name]:[])){
   if(!value||typeof value.id!=='string'||!value.id||value.id.includes('/'))fail('failed-precondition','Legacy record has an invalid identifier. Contact support.');
   const clean={...value};delete clean.photo;delete clean.signature;
   planned.push([school.collection(name).doc(value.id),clean,school.collection('deletedRecords').doc(name+'__'+value.id)]);
  }
  for(const name of keyed)for(const [key,value] of Object.entries(data[name]||{})){
   const id=encodeURIComponent(key),classId=key.split('__')[0];
   const record=['grades','remarks'].includes(name)?{classId,entries:value}:{...value,...(name==='attendance'?{classId}:{}),...(name.includes('Attendance')||name==='attendance'?{entries:value.entries||value}:{})};
   planned.push([school.collection(name).doc(id),record,school.collection('deletedRecords').doc(name+'__'+id)]);
  }
  if(planned.length>440)fail('resource-exhausted','Legacy school requires a supervised migration. No records were changed.');
  const states=await Promise.all(planned.map(async ([ref,,marker])=>[await tx.get(ref),await tx.get(marker)]));
  planned.forEach(([ref,value],i)=>{if(!states[i][0].exists&&!states[i][1].exists)tx.set(ref,value);});
  const next={...data,schemaVersion:4};arrays.concat(keyed).forEach(name=>delete next[name]);
  tx.set(school,next);return {migrated:true};
 }));
 exports.authorizeParentReports=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request),classId=request.data?.classId;
  if(typeof classId!=='string'||!classId||classId.includes('/'))fail('invalid-argument','Select a report class.');
  if(u.role!=='headteacher'&&(!(u.formClassIds||[]).includes(classId)||!(u.assignedClassIds||[]).includes(classId)))fail('permission-denied','Only the Head Teacher or assigned class/form teacher can print complete parent reports.');
  if(!(await tx.get(db.collection('schools').doc(u.schoolId).collection('classes').doc(classId))).exists)fail('not-found','This class no longer exists.');
  return {authorized:true,classId};
 }));
 exports.getSchoolReportStaff=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request);const snap=await tx.get(db.collection('schools').doc(u.schoolId).collection('staff'));
  return {staff:snap.docs.map(d=>reportStaff(d.data(),d.id))};
 }));
 const personalFields=['name','sex','dob','registeredNo','licenseNo','emisNo','ssnitNo','ghanaCardId','academicQualification','professionalQualification','bankBranch','bankAccount','phone','email'];
 const schoolFields=['staffId','role','rank','notionalDate','substantiveDate','isActive'];
 const ownProfile=record=>Object.fromEntries([...personalFields,...schoolFields].filter(key=>record[key]!==undefined).map(key=>[key,record[key]]));
 async function linkedTeacher(tx,request){
  const u=await member(tx,request);
  if(u.role!=='teacher')fail('permission-denied','This page is for approved teachers.');
  if(typeof u.staffId!=='string'||!u.staffId||u.staffId.includes('/'))fail('failed-precondition','Ask your Head Teacher to attach your Staff record first.');
  const school=db.collection('schools').doc(u.schoolId),ref=school.collection('staff').doc(u.staffId);
  const snap=await tx.get(ref),record=snap.data();
  if(!record||record.userUid!==request.auth.uid)fail('failed-precondition','Your Staff link has changed. Ask your Head Teacher to check it.');
  return {u,ref,record};
 }
 exports.saveSchoolProfile=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request,true),school=db.collection('schools').doc(u.schoolId);
  const {changes,base}=request.data||{};
  if(!object(changes)||!object(base)||Object.keys(changes).length>60)fail('invalid-argument','Invalid Setup changes.');
  const snap=await tx.get(school);
  if(!snap.exists)fail('not-found','School not found.');
  const current=snap.data().profile||{},next={...current};
  for(const [key,value] of Object.entries(changes)){
   if(badKey(key)||key.includes('.')||key.includes('/')||['teacherName','logo'].includes(key))fail('invalid-argument','Invalid Setup field.');
   if(!Object.hasOwn(base,key))fail('invalid-argument','Original Setup value is required.');
   const blank=x=>x==null||x==='';
   const same=(a,b)=>equal(a,b)||(blank(a)&&blank(b));
   if(!same(current[key],base[key])&&!same(current[key],value))fail('aborted','School Setup changed on another device. Sync to review the current settings before saving. Your local edits are preserved.');
   if(['schoolName','currentYear','currentTerm'].includes(key)&&String(current[key]||'').trim()&&!String(value||'').trim())fail('failed-precondition','Saved school name, term and academic year cannot be replaced with blanks.');
   next[key]=value;
  }
  if(typeof next.schoolName!=='string'||!next.schoolName.trim())fail('failed-precondition','Enter or recover the school name in Setup before syncing settings.');
  if(Buffer.byteLength(JSON.stringify(next))>200000)fail('resource-exhausted','Setup data is too large.');
  if(!equal(current,next)&&typeof current.schoolName==='string'&&current.schoolName.trim())tx.set(school.collection('profileRecovery').doc('previous'),{schoolId:u.schoolId,profile:current,savedAt:admin.firestore.FieldValue.serverTimestamp()});
  tx.update(school,{profile:next,schemaVersion:4,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
  return {saved:true};
 }));
 exports.saveSchoolEntity=callable(async request=>{
  const {field,key,base,value}=request.data||{};
  const arrays=['students','staff','classes','subjects'];
  if(![...arrays,'schoolCalendar'].includes(field)||typeof key!=='string'||!key||key.length>500
    ||(field!=='schoolCalendar'&&key.includes('/'))||!object(value)||(base!==null&&!object(base))
    ||Buffer.byteLength(JSON.stringify(value))>200000)fail('invalid-argument','Invalid school record.');
  if(['photo','signature'].some(name=>Object.hasOwn(value,name)))fail('invalid-argument','Upload images through the protected image service.');
  if(arrays.includes(field)&&(value.id!==undefined&&value.id!==key||base?.id!==undefined&&base.id!==key))fail('invalid-argument','Record identity cannot change.');
  return db.runTransaction(async tx=>{
   const u=await member(tx,request),school=db.collection('schools').doc(u.schoolId),id=field==='schoolCalendar'?encodeURIComponent(key):key;
   const ref=school.collection(field).doc(id);
   const [existing,marker]=await Promise.all([tx.get(ref),tx.get(school.collection('deletedRecords').doc(field+'__'+id))]);
   if(!existing.exists&&base!==null)fail('failed-precondition','This record was removed on another device. Your local edit remains pending.');
   if(!existing.exists&&marker.exists)fail('failed-precondition','This record was deleted. Use the explicit recovery process.');
   const remote=existing.data()||{};
   if(arrays.includes(field)&&remote.id!==undefined&&remote.id!==key)fail('failed-precondition','Cloud record identity needs recovery.');
   if(field==='students'){
    const source=String(remote.classId||value.classId||''),destination=String(value.classId||'');
    if(!destination||!(await tx.get(school.collection('classes').doc(destination))).exists)fail('failed-precondition','Choose an existing class before saving this pupil.');
    if(u.role!=='headteacher'&&(!(u.assignedClassIds||[]).includes(source)||source!==destination))fail('permission-denied','Class access or Head Teacher transfer required.');
   }else if(u.role!=='headteacher')fail('permission-denied','Head Teacher access required.');
   const clean=x=>Object.fromEntries(Object.entries(x||{}).filter(([name])=>name!=='updatedAt'));
   let merged;
   try{merged=mergeEdit(base===null?null:clean(base),clean(value),clean(remote),()=>{});}
   catch(error){fail(error.message==='conflict'?'aborted':'invalid-argument',error.message==='conflict'?'Another device changed this record. Your local edit remains pending for review.':'Invalid school record field.');}
   if(!object(merged))fail('failed-precondition','This record needs recovery before saving.');
   if(arrays.includes(field))merged.id=key;
   if(field==='students'){
    if(!merged.classId||!(await tx.get(school.collection('classes').doc(merged.classId))).exists)fail('failed-precondition','The pupil class changed. Reload before saving.');
    if(u.role!=='headteacher'&&merged.classId!==remote.classId&&existing.exists)fail('permission-denied','Only the Head Teacher can transfer a pupil.');
   }
   if(field==='classes'&&merged.classTeacherId&&merged.classTeacherId!==remote.classTeacherId){
    const staffId=merged.classTeacherId;
    if(typeof staffId!=='string'||staffId.length>250||staffId.includes('/')||badKey(staffId))fail('invalid-argument','Choose a valid Class Teacher.');
    const teacher=await tx.get(school.collection('staff').doc(staffId));
    if(!teacher.exists||!teachingStaffRole(teacher.data()?.role))fail('failed-precondition','Choose a Teacher, Head Teacher or Assistant Head Teacher Staff record as Class Teacher. Support Staff cannot hold this role.');
   }
   if(field==='staff'&&existing.exists&&teachingStaffRole(remote.role)&&!teachingStaffRole(merged.role)){
    const assigned=await tx.get(school.collection('classes').where('classTeacherId','==',key));
    if(assigned.docs.length)fail('failed-precondition','Remove this person as Class Teacher in Classes before changing their Staff role to a support role.');
   }
   if(field==='staff'&&(existing.exists&&merged.userUid!==remote.userUid||!existing.exists&&merged.userUid))fail('permission-denied','Staff account links are managed separately.');
   // Older cloud records may still contain inline images. Preserve those
   // unchanged until their separate image migration has completed.
   if(Buffer.byteLength(JSON.stringify(merged))>900000)fail('resource-exhausted','School record is too large.');
   tx.set(ref,{...merged,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
   return {saved:true,value:merged};
  });
 });
 exports.changeSchoolCalendar=callable(async request=>{
  const {key,base,value,previousKey,previousBase}=request.data||{};
  const validKey=k=>typeof k==='string'&&k.length>0&&k.length<=500;
  if(!validKey(key)||(previousKey!==undefined&&(!validKey(previousKey)||previousKey===key))
    ||(base!==null&&!object(base))||(value!==null&&!object(value))
    ||(previousKey!==undefined&&previousBase!==null&&!object(previousBase))
    ||Buffer.byteLength(JSON.stringify(request.data||{}))>20000)fail('invalid-argument','Invalid calendar change.');
  return db.runTransaction(async tx=>{
   const u=await member(tx,request,true),school=db.collection('schools').doc(u.schoolId);
   const ref=school.collection('schoolCalendar').doc(encodeURIComponent(key));
   const oldRef=previousKey===undefined?null:school.collection('schoolCalendar').doc(encodeURIComponent(previousKey));
   const [snap,oldSnap]=await Promise.all([tx.get(ref),oldRef?tx.get(oldRef):Promise.resolve(null)]);
   const clean=x=>x==null?null:Object.fromEntries(Object.entries(x).filter(([name])=>name!=='updatedAt'));
   const remote=snap.exists?clean(snap.data()):null,original=clean(base);
   if((original!==null&&!snap.exists)||(value===null&&snap.exists&&!equal(original,remote)))fail('aborted','Calendar date changed on another device. Reload and review before saving.');
   if(oldRef&&(!oldSnap.exists||!equal(clean(oldSnap.data()),clean(previousBase))))fail('aborted','The original calendar date changed on another device. Reload and review before moving it.');
   if(value!==null){
    let merged;
    try{merged=mergeEdit(original,clean(value),remote,()=>{});}catch(error){fail('aborted','Calendar date changed on another device. Reload and review before saving.');}
    if(!object(merged))fail('invalid-argument','Invalid calendar date.');
    tx.set(ref,{...merged,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
   }else if(snap.exists)tx.delete(ref);
   if(oldRef)tx.delete(oldRef);
   return {saved:true};
  });
 });
 exports.ensureHeadStaffLink=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request,true),school=db.collection('schools').doc(u.schoolId);
  const {record,base}=request.data||{},id=record?.id;
  if(!object(record)||typeof id!=='string'||!id||id.includes('/')||id.length>250||badKey(id)
    ||(base!==null&&!object(base))||record.userUid!==request.auth.uid
    ||!String(record.role||'').toLowerCase().includes('head teacher')
    ||Object.hasOwn(record,'signature')||String(record.signatureUrl||'').startsWith('data:')
    ||Buffer.byteLength(JSON.stringify(record))>200000)
   fail('invalid-argument','Invalid Head Teacher Staff link.');
  const ref=school.collection('staff').doc(id),userRef=db.collection('users').doc(request.auth.uid);
  const [snap,linked,marker]=await Promise.all([tx.get(ref),tx.get(school.collection('staff').where('userUid','==',request.auth.uid)),tx.get(school.collection('deletedRecords').doc('staff__'+id))]);
  if(!snap.exists&&marker.exists)fail('failed-precondition','This Staff record was deleted. Restore it explicitly before linking.');
  if(!snap.exists&&base!==null)fail('aborted','The Staff record changed. Reload before linking.');
  if(linked.docs.some(doc=>doc.id!==id))fail('failed-precondition','This account already has another Staff link. Review Manage Teachers.');
  const remote=snap.data()||{};
  if(remote.userUid&&remote.userUid!==request.auth.uid)fail('permission-denied','This Staff record is linked to another account.');
  if(u.staffId&&u.staffId!==id)fail('failed-precondition','Your account is linked to another Staff record. Review Manage Teachers.');
  const clean=x=>Object.fromEntries(Object.entries(x||{}).filter(([name])=>!['updatedAt','userUid'].includes(name)));
  let merged;
  try{merged=mergeEdit(base===null?null:clean(base),clean(record),clean(remote),()=>{});}
  catch(error){fail('aborted','Staff details changed on another device. Reload before linking.');}
  tx.set(ref,{...merged,id,userUid:request.auth.uid,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
  tx.set(userRef,{staffId:id,staffLinkedAt:admin.firestore.FieldValue.serverTimestamp()},{merge:true});
  return {saved:true,staffId:id};
 }));
 exports.restoreSchoolEntities=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request,true),school=db.collection('schools').doc(u.schoolId);
  const {field,records}=request.data||{};
  if(!['students','staff'].includes(field)||!Array.isArray(records)||!records.length||records.length>25
    ||Buffer.byteLength(JSON.stringify(records))>500000)fail('invalid-argument','Select up to 25 records for recovery.');
  const ids=new Set(),items=[];
  for(const value of records){
   const id=value?.id;
   if(!object(value)||typeof id!=='string'||!id||id.includes('/')||id.length>250||badKey(id)||ids.has(id)
     ||typeof value.name!=='string'||!value.name.trim())fail('invalid-argument','Invalid recovery record.');
   ids.add(id);
   const clean={...value};delete clean.photo;delete clean.signature;delete clean.updatedAt;
   if(String(clean.photoUrl||'').startsWith('data:')||String(clean.signatureUrl||'').startsWith('data:'))fail('invalid-argument','Inline images cannot be restored to school records.');
   items.push({id,clean,ref:school.collection(field).doc(id),marker:school.collection('deletedRecords').doc(field+'__'+id)});
  }
  const states=await Promise.all(items.map(async item=>({snap:await tx.get(item.ref),marker:await tx.get(item.marker)})));
  for(let i=0;i<items.length;i++){
   const item=items[i],state=states[i];
   if(state.snap.exists)continue;
   if(field==='students'){
    if(typeof item.clean.classId!=='string'||!item.clean.classId||!(await tx.get(school.collection('classes').doc(item.clean.classId))).exists)
     fail('failed-precondition','A recovered pupil needs a current saved class.');
   }else if(item.clean.userUid){
    const link=await tx.get(db.collection('users').doc(String(item.clean.userUid)));
    if(!link.exists||link.data()?.schoolId!==u.schoolId||link.data()?.staffId!==item.id)
     fail('failed-precondition','A Staff account link needs review in Manage Teachers before recovery.');
   }
  }
  const saved=[];
  items.forEach((item,i)=>{
   if(states[i].marker.exists)tx.delete(item.marker);
   if(states[i].snap.exists){
    const current={...states[i].snap.data(),id:item.id};delete current.photo;delete current.signature;delete current.updatedAt;
    if(String(current.photoUrl||'').startsWith('data:'))current.photoUrl='';
    if(String(current.signatureUrl||'').startsWith('data:'))current.signatureUrl='';
    saved.push(current);return;
   }
   tx.create(item.ref,item.clean);saved.push(item.clean);
  });
  return {saved,restored:states.filter(state=>!state.snap.exists).length};
 }));
 exports.deleteSchoolEntities=callable(async request=>db.runTransaction(async tx=>{
  const {field,bases}=request.data||{},u=await member(tx,request,field!=='students');
  if(!['students','staff','classes','subjects'].includes(field)||!object(bases)||Buffer.byteLength(JSON.stringify(bases))>6000000)
   fail('invalid-argument','Invalid records for deletion.');
  const ids=Object.keys(bases);
  if(!ids.length||ids.length>220||ids.some(id=>!id||id.length>250||id.includes('/')||badKey(id)||!object(bases[id])))
   fail('invalid-argument','Select between 1 and 220 saved records.');
  const school=db.collection('schools').doc(u.schoolId),refs=ids.map(id=>school.collection(field).doc(id));
  const snaps=await Promise.all(refs.map(ref=>tx.get(ref)));
  const clean=(value,id)=>Object.fromEntries(Object.entries({...value,id}).filter(([name])=>!['updatedAt','photo','signature'].includes(name)));
  for(let i=0;i<ids.length;i++){
   const remote=snaps[i].data();
   if(!snaps[i].exists||!equal(clean(remote,ids[i]),clean(bases[ids[i]],ids[i])))
    fail('aborted','A selected record changed on another device. Reload before deleting.');
   if(field==='students'&&u.role!=='headteacher'&&!(u.assignedClassIds||[]).includes(remote.classId))
    fail('permission-denied','Class access required for pupil deletion.');
   if(field==='staff'&&remote.userUid)fail('failed-precondition','Unlink this Staff account in Manage Teachers before deleting the record.');
  }
  const hasData=value=>{
   if(value===null||value===undefined)return false;
   if(typeof value==='string')return !!value.trim();
   if(Array.isArray(value))return value.some(hasData);
   if(object(value))return Object.values(value).some(hasData);
   return true;
  };
  if(field==='classes'){
   const checks=await Promise.all(['students','grades','attendance','remarks'].map(name=>tx.get(school.collection(name))));
   for(const id of ids){
    if(checks[0].docs.some(doc=>doc.data()?.classId===id))fail('failed-precondition','A selected class still has pupils.');
    for(let i=1;i<checks.length;i++)if(checks[i].docs.some(doc=>{
     let key=doc.id;try{key=decodeURIComponent(key);}catch(_){}
     if(doc.data()?.classId!==id&&!key.startsWith(id+'__'))return false;
     return !object(doc.data()?.entries)||hasData(doc.data().entries);
    }))fail('failed-precondition','A selected class still has saved academic records.');
   }
  }
  if(field==='subjects'){
   const grades=await tx.get(school.collection('grades'));
   if(grades.docs.some(doc=>Object.values(doc.data()?.entries||{}).some(student=>object(student)&&ids.some(id=>hasData(student[id])))))
    fail('failed-precondition','A selected subject still has saved grades. Use the reviewed grade cascade.');
  }
  const deletions=[];
  ids.forEach((id,index)=>{
   const version=crypto.randomUUID();
   tx.set(school.collection('deletedRecords').doc(field+'__'+id),{collection:field,id,version,deletedAt:admin.firestore.FieldValue.serverTimestamp(),deletedBy:request.auth.uid});
   tx.delete(refs[index]);deletions.push({collection:field,id,version});
  });
  return {deleted:ids.length,deletions};
 }));
 exports.updateSchoolImageReference=callable(async request=>db.runTransaction(async tx=>{
  const {kind,id,storagePath,base}=request.data||{};
  if(!['student','staff','logo'].includes(kind)||typeof id!=='string'||!id||id.length>250||id.includes('/')||badKey(id)
    ||typeof storagePath!=='string'||storagePath.length>600||!object(base)
    ||typeof base.storagePath!=='string'||base.storagePath.length>600
    ||typeof base.sourceUrl!=='string'||base.sourceUrl.length>2000)fail('invalid-argument','Invalid image reference.');
  const u=await member(tx,request,kind!=='student'),school=db.collection('schools').doc(u.schoolId);
  const prefix='schools/'+u.schoolId+'/';
  if(kind==='logo'&&id!=='school')fail('invalid-argument','Invalid school logo.');
  if(kind==='logo'&&storagePath&&storagePath!==prefix+'logos/school-logo')fail('invalid-argument','Invalid school logo path.');
  if(kind==='staff'&&storagePath&&storagePath!==prefix+'signatures/'+id)fail('invalid-argument','Invalid staff signature path.');
  if(kind==='student'&&storagePath){
   const parts=storagePath.split('/');
   if(parts.length!==5||parts[0]!=='schools'||parts[1]!==u.schoolId||parts[2]!=='student-photos'||!parts[3]||parts[4]!==id)
    fail('invalid-argument','Invalid pupil photo path.');
  }
  const ref=kind==='logo'?school:school.collection(kind==='student'?'students':'staff').doc(id),snap=await tx.get(ref);
  if(!snap.exists)fail('not-found','The image owner record no longer exists.');
  const value=kind==='logo'?snap.data().profile||{}:snap.data()||{},pathField=kind==='logo'?'logoStoragePath':kind==='staff'?'signatureStoragePath':'photoStoragePath',
   urlField=kind==='logo'?'logoUrl':kind==='staff'?'signatureUrl':'photoUrl';
  if(kind==='student'&&u.role!=='headteacher'){
   if(!(u.assignedClassIds||[]).includes(value.classId))fail('permission-denied','Pupil class access required.');
   if(storagePath&&storagePath.split('/')[3]!==value.classId)fail('permission-denied','A teacher may upload only to the pupil’s current class.');
  }
  const currentPath=String(value[pathField]||''),currentUrl=String(value[urlField]||'');
  if((currentPath!==base.storagePath||currentUrl!==base.sourceUrl)&&currentPath!==storagePath)
   fail('aborted','This image reference changed on another device. Review the latest photo or signature.');
  const changes={[pathField]:storagePath,[urlField]:'',updatedAt:admin.firestore.FieldValue.serverTimestamp()};
  if(kind==='staff')changes.signatureUpdatedAt=changes.updatedAt;
  if(kind==='logo')tx.set(ref,{profile:changes},{merge:true});else tx.set(ref,changes,{merge:true});
  return {saved:true};
 }));
 exports.getMyStaffProfile=callable(async request=>db.runTransaction(async tx=>{
  const {u,record}=await linkedTeacher(tx,request);
  return {staffRecordId:u.staffId,profile:ownProfile(record)};
 }));
 exports.updateMyStaffProfile=callable(async request=>db.runTransaction(async tx=>{
  const {u,ref,record}=await linkedTeacher(tx,request);
  const {staffRecordId,changes,base}=request.data||{};
  if(staffRecordId!==u.staffId)fail('failed-precondition','Your Staff link changed. Close this page and open it again.');
  if(!object(changes)||!object(base)||Object.keys(changes).length>personalFields.length)fail('invalid-argument','Invalid personal details.');
  const update={};
  for(const [key,value] of Object.entries(changes)){
   if(!personalFields.includes(key)||typeof value!=='string'||value.length>250)fail('invalid-argument','That field cannot be updated here.');
   if(StaffQualifications.choices[key]&&!StaffQualifications.valid(key,value.trim())){if(value===(record[key]??''))continue;fail('invalid-argument','Choose a listed academic or professional qualification, or Other.');}
   const text=value.trim();
   if(key==='name'&&!text)fail('invalid-argument','Full name is required.');
   if(key==='sex'&&!['','M','F'].includes(text))fail('invalid-argument','Select a valid sex.');
   if(key==='dob'&&text){
    const date=new Date(text+'T00:00:00Z');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(text)||!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==text||date>new Date())fail('invalid-argument','Enter a valid date of birth.');
   }
   if(key==='email'&&text&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text))fail('invalid-argument','Enter a valid contact email.');
   if((record[key]??'')!==(base[key]??'')&&(record[key]??'')!==text)fail('aborted','This detail was updated by your Head Teacher. Reopen My Details to review the latest value.');
   update[key]=text;
  }
  if(Object.keys(update).length)tx.update(ref,{...update,updatedAt:admin.firestore.FieldValue.serverTimestamp(),personalDetailsUpdatedBy:request.auth.uid});
  return {staffRecordId:u.staffId,profile:ownProfile({...record,...update})};
 }));
 exports.saveSchoolRecord=callable(async request=>{
  const {field,key,base,value,deletionVersion=null,correctionReason}=request.data||{};
  if(!['grades','attendance','teacherAttendance','remarks'].includes(field)||typeof key!=='string'||!key||key.length>500||!object(value))fail('invalid-argument','Invalid record.');
  const classId=key.split('__')[0];
  return db.runTransaction(async tx=>{
   const u=await member(tx,request);const school=db.collection('schools').doc(u.schoolId);const id=encodeURIComponent(key);
   if(field==='teacherAttendance'){
    if(!(await canMarkStaffAttendance(tx,u,request.auth.uid,school)))fail('permission-denied','Staff attendance access required.');
   }else if(u.role!=='headteacher'&&!(u.assignedClassIds||[]).includes(classId))fail('permission-denied','Class access required.');
   if(field==='remarks'&&u.role!=='headteacher'&&!(u.formClassIds||[]).includes(classId))fail('permission-denied','Class remarks require a class/form teacher assignment.');
   const ref=school.collection(field).doc(id);
   if(field!=='teacherAttendance'&&!(await tx.get(school.collection('classes').doc(classId))).exists)fail('failed-precondition','This class no longer exists. Reload the school records.');
   const [existing,tombstone]=await Promise.all([tx.get(ref),tx.get(school.collection('deletedRecords').doc(field+'__'+id))]);
   const currentDeletionVersion=tombstone.exists ? (tombstone.data().version || 'legacy-deletion') : null;
   if(deletionVersion!==currentDeletionVersion)fail('failed-precondition','This record was cleared on another device. Reload before entering new values. Your pending edit remains on this device.');
   const data=existing.data()||{};
   const remote=(field==='grades'||field==='remarks')?(data.entries||{}):Object.fromEntries(Object.entries(data).filter(([k])=>k!=='updatedAt'));
   // A confirmed pupil deletion takes precedence over stale scores for that
   // pupil only. Do not rebase or overwrite any surviving pupil's edits.
   const deletedPupils=new Set();
   const pupilEntries=record=>field==='attendance' && object(record?.entries)?record.entries:(record||{});
   if(['grades','attendance','remarks'].includes(field)){
    const oldEntries=pupilEntries(base),nextEntries=pupilEntries(value);
    for(const pupil of Object.keys(oldEntries).filter(id=>!Object.hasOwn(nextEntries,id))){
     if(badKey(pupil) || pupil.includes('/'))fail('invalid-argument','Invalid pupil identifier.');
     const marker=await tx.get(school.collection('deletedRecords').doc('students__'+pupil));
     if(marker.exists){
      const student=await tx.get(school.collection('students').doc(pupil));
      if(!student.exists)deletedPupils.add(pupil);
     }
    }
   }
   const withoutDeletedPupils=record=>{
    const copy=JSON.parse(JSON.stringify(record||{}));
    const entries=pupilEntries(copy);
    deletedPupils.forEach(id=>delete entries[id]);
    return copy;
   };
   const validate=(path,v)=>{
    if(field==='grades'){
     // Student/subject deletion removes a container, not a single score.
     // Validate every removed score; mergeEdit still checks the whole subtree
     // against remote changes before accepting the deletion.
     if(v===undefined && (path.length===1 || path.length===2)){
      const previous=path.reduce((node,key)=>node?.[key],base);
      if(!object(previous))fail('invalid-argument','Invalid grade field.');
      if(path.length===2 && u.role!=='headteacher' && !deletedPupils.has(path[0]) && !(u.assignedSubjectIds||[]).includes(path[1]))fail('permission-denied','Subject is not assigned.');
      mergeEdit(previous,{},previous,validate,path);
      return;
     }
     if(path.length!==3||!['c','e'].includes(path[2]))fail('invalid-argument','Invalid grade field.');
     if(u.role!=='headteacher'&&!(v===undefined&&deletedPupils.has(path[0]))&&!(u.assignedSubjectIds||[]).includes(path[1]))fail('permission-denied','Subject is not assigned.');
     if(v!==undefined&&(typeof v!=='number'||!Number.isFinite(v)||v<0||v>(path[2]==='c'?60:100)))fail('invalid-argument','Grade out of range.');
    }else if(field!=='remarks'&&path[0]==='classId'&&v!==classId)fail('invalid-argument','Class cannot change.');
   };
   const clean=x=>Object.fromEntries(Object.entries(x||{}).filter(([k])=>k!=='updatedAt'));
   let merged;
   try{merged=mergeEdit(clean(withoutDeletedPupils(base)),clean(value),withoutDeletedPupils(remote),validate);}catch(e){if(e instanceof HttpsError)throw e;fail(e.message==='conflict'?'aborted':'invalid-argument',e.message==='conflict'?'Another device changed this record. Your local edit is preserved. Review the current cloud record before retrying.':'Invalid field.');}
   if(['attendance','teacherAttendance'].includes(field)){
    const nonTeaching=field==='teacherAttendance'&&key.startsWith('nonTeaching__');
    const parts=key.split('__'),offset=field==='attendance'||nonTeaching?1:0,term=parts[offset],year=parts[offset+1],date=parts[offset+2];
    if(parts.length!==(field==='attendance'||nonTeaching?4:3)
      || !/^Term [123]$/.test(term||'') || !/^\d{4}\/\d{4}$/.test(year||'')
      || value.term!==undefined&&value.term!==term || value.year!==undefined&&value.year!==year
      || value.date!==undefined&&value.date!==date
      || field==='attendance'&&value.classId!==undefined&&value.classId!==classId)
      fail('invalid-argument','Attendance date or period does not match the record.');
    if(nonTeaching){
     if(parts.length!==4||!/^Term [123]$/.test(term)||!/^\d{4}\/\d{4}$/.test(year)||!/^\d{4}-\d{2}-\d{2}$/.test(date)||value.register!=='nonTeaching')fail('invalid-argument','Invalid Support Staff attendance record.');
     for(const [staffId,status] of Object.entries(value.entries||{})){
      if(badKey(staffId)||staffId.includes('/')||!['P','A','L','E','O'].includes(status))fail('invalid-argument','Invalid Support Staff attendance mark.');
      const person=(await tx.get(school.collection('staff').doc(staffId))).data();
      const role=String(person?.role||'').toLowerCase().replace(/\s+/g,'');
      if(!role||role.includes('teacher'))fail('failed-precondition','This person is no longer Support Staff. Refresh the register.');
     }
    }
    {
     const [schoolSnap,calendarSnap]=await Promise.all([
      tx.get(school),tx.get(school.collection('schoolCalendar').doc(encodeURIComponent(term+'__'+year+'__'+date)))
     ]);
     const day=activeAttendanceDate(schoolSnap.data()?.profile||{},term,year,date,calendarSnap.data());
     // Only confirmed deleted-pupil cleanup may touch a locked record.
     // Its merged result must equal the latest cloud data minus those pupils,
     // preserving every surviving mark and all other metadata, even on retries.
     const deletionCleanupOnly=field==='attendance' && deletedPupils.size>0
       && equal(clean(merged),clean(withoutDeletedPupils(remote)));
     if(!day.allowed && !deletionCleanupOnly)fail('failed-precondition','Choose an open school day within the active term. Existing records are preserved.');
    }
    if(field==='teacherAttendance'&&Object.values(merged.entries||{}).includes('S')){const profile=(await tx.get(school)).data()?.profile||{};if(!['include','exclude'].includes(profile.teacherStrikeRatioPolicy))fail('failed-precondition','Set the individual strike attendance ratio policy first.');}
   }
   const corrections=[];
   if(field==='attendance'||field==='teacherAttendance'){
    const oldEntries=object(remote.entries)?remote.entries:{},newEntries=object(merged.entries)?merged.entries:{};
    for(const personId of new Set([...Object.keys(oldEntries),...Object.keys(newEntries)])){
     if(deletedPupils.has(personId))continue;
     const oldMark=String(oldEntries[personId]||'').trim(),newMark=String(newEntries[personId]||'').trim();
     if(oldMark&&oldMark!==newMark)corrections.push({personId,oldMark,newMark});
    }
    if(corrections.length){
     const reason=String(correctionReason||'').trim();
     if(reason.length<3||reason.length>500||/[\u0000-\u001f]/.test(reason))fail('failed-precondition','Enter a reason for changing a saved attendance mark, then retry the pending save.');
     const now=Date.now(),actor=String(u.displayName||u.email||request.auth.token?.name||request.auth.token?.email||request.auth.uid).slice(0,120);
     const history=school.collection('attendanceCorrectionHistory').doc(encodeURIComponent(field+'__'+key));
     for(const item of corrections)tx.create(history.collection('events').doc(crypto.randomUUID()),{
      field,recordKey:key,personId:item.personId,oldMark:item.oldMark,newMark:item.newMark,reason,
      changedByUid:request.auth.uid,changedBy:actor,atMs:now,at:admin.firestore.FieldValue.serverTimestamp()
     });
    }
   }
   const document=(field==='grades'||field==='remarks')?{classId,entries:merged}:merged;
   if(field==='attendance')document.classId=classId;
   if(Buffer.byteLength(JSON.stringify(document))>750000)fail('resource-exhausted','Record too large.');
   tx.set(ref,{...document,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
   return {saved:true,corrections:corrections.length};
  });
 });
 exports.getAttendanceCorrectionHistory=callable(async request=>{
  const {field,key}=request.data||{};
  if(!['attendance','teacherAttendance'].includes(field)||typeof key!=='string'||!key||key.length>500)fail('invalid-argument','Choose an attendance register.');
  return db.runTransaction(async tx=>{
   const u=await member(tx,request),school=db.collection('schools').doc(u.schoolId);
   const classId=key.split('__')[0];
   if(field==='teacherAttendance'){
    if(!(await canMarkStaffAttendance(tx,u,request.auth.uid,school)))fail('permission-denied','Staff attendance access required.');
   }else if(u.role!=='headteacher'&&!(u.assignedClassIds||[]).includes(classId))fail('permission-denied','Class access required.');
   const ref=school.collection(field).doc(encodeURIComponent(key));
   const record=await tx.get(ref);
   if(!record.exists)return {events:[]};
   if(field==='attendance'&&record.data()?.classId!==classId)fail('failed-precondition','Attendance class changed. Reopen the register.');
   const history=school.collection('attendanceCorrectionHistory').doc(encodeURIComponent(field+'__'+key));
   const snapshots=await tx.get(history.collection('events').orderBy('atMs','desc').limit(100));
   return {events:snapshots.docs.map(doc=>{const item=doc.data()||{};return {
    personId:String(item.personId||''),oldMark:String(item.oldMark||''),newMark:String(item.newMark||''),
    reason:String(item.reason||''),changedBy:String(item.changedBy||''),atMs:Number(item.atMs||0)
   };})};
  });
 });
 exports.deleteSubjectsWithGrades=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request,true),school=db.collection('schools').doc(u.schoolId);
  const raw=request.data&&Array.isArray(request.data.subjectIds)?request.data.subjectIds:[];
  const ids=[...new Set(raw.map(value=>String(value||'').trim()).filter(Boolean))];
  if(!ids.length||ids.length>25||ids.some(id=>id.length>250||id.includes('/')||badKey(id)))fail('invalid-argument','Select between 1 and 25 valid subjects.');
  const subjectRefs=ids.map(id=>school.collection('subjects').doc(id));
  const subjectSnaps=await Promise.all(subjectRefs.map(ref=>tx.get(ref)));
  if(request.data?.bases!==undefined){
   const bases=request.data.bases;
   if(!object(bases)||ids.some((id,index)=>!object(bases[id])||!subjectSnaps[index].exists||
     !equal(Object.fromEntries(Object.entries({...subjectSnaps[index].data(),id}).filter(([name])=>name!=='updatedAt')),
       Object.fromEntries(Object.entries({...bases[id],id}).filter(([name])=>name!=='updatedAt')))))
    fail('aborted','A selected subject changed on another device. Reload before deleting.');
  }
  const gradeSnap=await tx.get(school.collection('grades'));
  const updates=[];let removedRefs=0;
  for(const doc of gradeSnap.docs){
    const data=doc.data()||{},entries=JSON.parse(JSON.stringify(data.entries||{}));let changed=false;
    for(const studentId of Object.keys(entries)){
      const student=entries[studentId];if(!object(student))continue;
      for(const id of ids){if(Object.hasOwn(student,id)){delete student[id];removedRefs++;changed=true;}}
      if(!Object.keys(student).length){delete entries[studentId];changed=true;}
    }
    if(changed)updates.push([school.collection('grades').doc(doc.id),entries]);
  }
  if(updates.length+ids.length*2>430)fail('resource-exhausted','This subject is linked to too many academic records for one safe deletion. No records were changed.');
  const crypto=require('node:crypto'),deletions=[];
  updates.forEach(([ref,entries])=>tx.set(ref,{entries,updatedAt:admin.firestore.FieldValue.serverTimestamp()},{merge:true}));
  ids.forEach((id,index)=>{
    const version=crypto.randomUUID(),subjectRef=subjectRefs[index],marker=school.collection('deletedRecords').doc('subjects__'+id);
    tx.set(marker,{collection:'subjects',id,version,deletedAt:admin.firestore.FieldValue.serverTimestamp(),deletedBy:request.auth.uid,cascadeGrades:true});
    tx.delete(subjectRef);
    deletions.push({collection:'subjects',id,version});
  });
  return {deleted:subjectSnaps.filter(snap=>snap.exists).length,gradeDocuments:updates.length,gradeReferences:removedRefs,deletions};
 }));
 exports.applySchoolYearChange=callable(async request=>db.runTransaction(async tx=>{
  const u=await member(tx,request,true);const school=db.collection('schools').doc(u.schoolId);const input=request.data||{};
  if(!['rollover','restore'].includes(input.mode))fail('invalid-argument','Invalid year operation.');
  const names=['students','classes','subjects','grades','attendance','teacherAttendance','schoolCalendar','remarks','staff'];
  const schoolSnap=await tx.get(school);const collections=await Promise.all(names.map(n=>tx.get(school.collection(n))));
  const data=Object.fromEntries(names.map((n,i)=>[n,collections[i].docs.map(d=>({...d.data(),id:d.id}))]));const settings=schoolSnap.data()?.profile||{};
  const stamp=new Date().toISOString();let students,nextSettings,archiveId,snapshot,rolloverFingerprint='';
  if(input.mode==='rollover'){
   const {fromYear,toYear,decisions}=input;
   const validYear=y=>typeof y==='string'&&/^\d{4}\/\d{4}$/.test(y)&&Number(y.slice(5))===Number(y.slice(0,4))+1;
   if(!validYear(fromYear)||!validYear(toYear)||Number(toYear.slice(0,4))!==Number(fromYear.slice(0,4))+1||!object(decisions))fail('invalid-argument','Invalid academic year or decisions.');
   if(!['Term 1','Term 2','Term 3'].includes(input.expectedTerm))fail('failed-precondition','Refresh SchoolHub and review the current term before rollover.');
   if(!object(input.expectedRoster))fail('failed-precondition','Refresh SchoolHub and prepare the rollover again so the reviewed roster can be checked.');
   const operationFingerprint=require('node:crypto').createHash('sha256').update(JSON.stringify([fromYear,toYear,Object.keys(decisions).sort().map(id=>[id,decisions[id]?.decision,decisions[id]?.destinationClassId||'']),Object.keys(input.expectedRoster).sort().map(id=>[id,input.expectedRoster[id]])])).digest('hex');
   rolloverFingerprint=operationFingerprint;
   archiveId='year_'+String(fromYear).replace(/[^a-z0-9]+/gi,'_');
   const archive=await tx.get(school.collection('yearRollovers').doc(archiveId));
   if(archive.exists){if(archive.data().operationFingerprint&&archive.data().operationFingerprint!==operationFingerprint)fail('already-exists','This year was already rolled over with different reviewed decisions. Refresh before continuing.');if(settings.lastYearRollover?.id===archiveId&&settings.currentYear===toYear)return {completed:true,repeated:true};fail('already-exists','This year already has an archive. Review it before another rollover.');}
   if(settings.currentTerm!==input.expectedTerm)fail('aborted','The current term changed after preparation. Restart the rollover review.');
   if(settings.currentYear!==fromYear)fail('aborted','The current year changed. Reload and review.');
   const activeRoster=Object.fromEntries(data.students.filter(s=>s.isActive!==false).map(s=>[s.id,input.expectedClasses!==undefined?String(s.classId||''):s.classId]));
   if(!equal(input.expectedRoster,activeRoster))fail('aborted','The student roster or class placements changed after review. Restart the rollover.');
   const classIds=new Set(data.classes.map(c=>c.id));
   if(input.expectedClasses!==undefined){
    if(!object(input.expectedClasses))fail('failed-precondition','Refresh SchoolHub and prepare the rollover again so the reviewed classes can be checked.');
    const currentClasses=Object.fromEntries(data.classes.map(c=>[String(c.id),String(c.name||'')]).sort((a,b)=>a[0].localeCompare(b[0])));
    if(!equal(input.expectedClasses,currentClasses))fail('aborted','The class list changed after review. Restart the rollover and review the current classes.');
   }
   if(input.classMappings!==undefined){
    if(!object(input.classMappings))fail('invalid-argument','Invalid class mapping review.');
    for(const [source,destination] of Object.entries(input.classMappings))if(!classIds.has(source)||typeof destination!=='string'||(destination&&!classIds.has(destination)))
     fail('failed-precondition','A reviewed class mapping is no longer available. Restart the rollover.');
   }
   for(const s of data.students.filter(s=>s.isActive!==false)){
    const d=Object.hasOwn(decisions,s.id)?decisions[s.id]:null;if(!d||!['promote','repeat','graduate','leave'].includes(d.decision)||(d.decision==='promote'&&!classIds.has(d.destinationClassId)))fail('failed-precondition','Review every current student and destination.');
    if(d.decision==='repeat'&&!classIds.has(s.classId))fail('failed-precondition','A student is assigned to a class that no longer exists. Choose a valid destination or restore the class, then review again.');
   }
   students=data.students.map(s=>rolloverStudent(s,decisions[s.id],fromYear,toYear,stamp));
   nextSettings={...settings,currentYear:toYear,currentTerm:'Term 1',attendanceOutOf:'',nextTermBegins:'',lastYearRollover:{id:archiveId,fromYear,toYear,at:stamp}};
   snapshot={app:'AlatiphA SchoolHub',type:'academic-year-rollover',schoolId:u.schoolId,fromYear,toYear,createdAt:stamp,rolloverPlan:{decisions,appliedClassMappings:object(input.classMappings)?input.classMappings:{}},data:{...data,settings}};
  }else{
   snapshot=input.snapshot;
   if(!snapshot||snapshot.app!=='AlatiphA SchoolHub'||!Array.isArray(snapshot.data?.classes)||!/^\d{4}\/\d{4}$/.test(snapshot.fromYear||'')||!/^\d{4}\/\d{4}$/.test(snapshot.toYear||'')||Number(snapshot.fromYear.slice(5))!==Number(snapshot.fromYear.slice(0,4))+1||Number(snapshot.toYear.slice(0,4))!==Number(snapshot.fromYear.slice(5))||Number(snapshot.toYear.slice(5))!==Number(snapshot.toYear.slice(0,4))+1||snapshot.data?.settings?.currentYear!==snapshot.fromYear||snapshot.schoolId!==u.schoolId||snapshot.type!=='academic-year-rollover'||!Array.isArray(snapshot.data?.students)||!object(snapshot.data?.settings))fail('invalid-argument','A complete backup from this school is required.');
   students=snapshot.data.students;
   const seen=new Set();for(const s of students){if(!s||typeof s.id!=='string'||!s.id||s.id.includes('/')||seen.has(s.id))fail('invalid-argument','Invalid or duplicate student.');seen.add(s.id);}
   nextSettings=snapshot.data.settings;
   const crypto=require('node:crypto');archiveId='restore_'+crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0,32);
   const previous=await tx.get(school.collection('yearRollovers').doc(archiveId));
   if(previous.exists){if(settings.currentYear===nextSettings.currentYear)return {completed:true,repeated:true};fail('already-exists','This backup has already been restored. Reload to see the current state.');}
   if(settings.currentYear!==input.expectedYear)fail('aborted','The current year changed. Reload and review.');
   snapshot={app:'AlatiphA SchoolHub',type:'pre-emergency-restore',schoolId:u.schoolId,createdAt:stamp,data:{...data,settings}};
  }
  let chunks;try{chunks=archiveParts(snapshot);}catch(e){fail('resource-exhausted',e.message);}
  // Bound the operation before writing; no multi-batch partial application.
  if(students.length*(input.mode==='restore'?2:1)+chunks.length+2>450 || Buffer.byteLength(JSON.stringify({students,nextSettings,chunks}))>8*1024*1024)fail('resource-exhausted','This school exceeds the safe atomic year-change limit. No changes were made. Contact support for a supervised migration.');
  const archive=school.collection('yearRollovers').doc(archiveId);
  tx.create(archive,{type:input.mode,createdAt:stamp,createdBy:request.auth.uid,chunkCount:chunks.length,immutable:true,...(rolloverFingerprint?{operationFingerprint:rolloverFingerprint}:{})});
  chunks.forEach((chunk,i)=>tx.create(archive.collection('snapshot').doc(String(i).padStart(4,'0')),{index:i,total:chunks.length,encoding:'base64-json',chunk}));
  students.forEach(s=>{const clean={...s};delete clean.photo;if(String(clean.photoUrl||'').startsWith('data:'))delete clean.photoUrl;if(input.mode==='restore')tx.delete(school.collection('deletedRecords').doc('students__'+s.id));tx.set(school.collection('students').doc(s.id),clean);});
  const cleanSettings={...nextSettings};delete cleanSettings.logo;tx.update(school,{profile:cleanSettings,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
  return {completed:true};
 }));
 return exports;
}
module.exports={register,mergeEdit,reportStaff,archiveParts,rolloverStudent};
