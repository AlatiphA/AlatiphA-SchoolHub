'use strict';
const crypto=require('node:crypto');
const norm=s=>String(s||'').trim().toLowerCase();
const nameKey=s=>norm(s).normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ');
const teachingStaffRole=role=>['teacher','headteacher','assistantheadteacher'].includes(norm(role).replace(/\s+/g,''));
const emailLockId=s=>crypto.createHash('sha256').update(norm(s)).digest('hex');
function register({onCall,HttpsError,db,admin}){
 const fail=(code,msg)=>{throw new HttpsError(code,msg);};
 const call=fn=>onCall({region:'us-central1',invoker:'public'},fn);
 async function member(tx,r,head=false){if(!r.auth)fail('unauthenticated','Sign in first.');const u=(await tx.get(db.collection('users').doc(r.auth.uid))).data();if(!u||!u.schoolId||u.status!=='active'||!['teacher','headteacher'].includes(u.role)||(head&&u.role!=='headteacher'))fail('permission-denied','Active school access required.');return u;}
 return {
 provisionTeacherAccount:call(async r=>{
  if(!r.auth)fail('unauthenticated','Sign in first.');
  const d=r.data||{},staffId=d.staffId;
  if(typeof staffId!=='string'||!staffId||staffId.includes('/'))fail('invalid-argument','Choose an existing Staff record.');
  const head=(await db.collection('users').doc(r.auth.uid).get()).data();
  if(!head||head.role!=='headteacher'||head.status!=='active'||!head.schoolId)fail('permission-denied','Only an active Head Teacher can create teacher accounts.');
  if(d.expectedSchoolId!==head.schoolId)fail('failed-precondition','Your school session changed. Reopen Manage Teachers.');
  const school=db.collection('schools').doc(head.schoolId),staffRef=school.collection('staff').doc(staffId);
  const initial=(await staffRef.get()).data();
  if(!initial)fail('not-found','Staff record not found. Refresh Staff and try again.');
  const email=norm(initial.email),name=String(initial.name||'').trim();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254)fail('failed-precondition','Add a valid email to this Staff record first.');
  if(!name||name.length>200||!teachingStaffRole(initial.role))fail('failed-precondition','Choose a Teacher, Head Teacher or Assistant Head Teacher Staff record with a valid name.');
  if(staffId===head.staffId||(head.email&&email===norm(head.email)))fail('already-exists','The current Head Teacher already has a school account. Review its Staff link instead.');
  if(initial.userUid)fail('already-exists','This Staff record already has a linked account. Open that account in Manage Teachers.');
  const password=crypto.randomBytes(18).toString('base64url');
  let authUser;
  try{authUser=await admin.auth().createUser({email,password,emailVerified:false,displayName:name});}
  catch(error){if(error.code==='auth/email-already-exists')fail('already-exists','An account already uses this email. Ask the teacher to sign in and join with the school code, then approve and link the existing account.');throw error;}
  try{
   await db.runTransaction(async tx=>{
    const headNow=(await tx.get(db.collection('users').doc(r.auth.uid))).data();
    if(!headNow||headNow.role!=='headteacher'||headNow.status!=='active'||headNow.schoolId!==head.schoolId)fail('permission-denied','Your Head Teacher access changed. No account was linked.');
    const staffSnap=await tx.get(staffRef),staff=staffSnap.data();
    if(!staff||staff.userUid||norm(staff.email)!==email||!teachingStaffRole(staff.role)
      ||staffId===headNow.staffId||(headNow.email&&email===norm(headNow.email)))fail('failed-precondition','This Staff record changed or already belongs to the Head Teacher. Reopen Manage Teachers.');
    const identityRef=school.collection('identityEmails').doc(emailLockId(email)),identity=await tx.get(identityRef);
    if(identity.exists&&identity.data().uid&&identity.data().uid!==authUser.uid)fail('already-exists','This email is already linked to another school account.');
    const members=await tx.get(db.collection('users').where('schoolId','==',head.schoolId));
    if(members.docs.some(doc=>{const u=doc.data();return ['teacher','headteacher'].includes(u.role)&&['pending','active','disabled'].includes(u.status)&&norm(u.email)===email;}))fail('already-exists','This email is already linked to another school account.');
    const now=admin.firestore.FieldValue.serverTimestamp();
    tx.create(db.collection('users').doc(authUser.uid),{schoolId:head.schoolId,role:'teacher',status:'pending',email,displayName:name,staffId,assignedClassIds:[],assignedSubjectIds:[],formClassIds:[],provisionedByHead:true,createdAt:now});
    tx.set(staffRef,{...staff,userUid:authUser.uid});
    tx.set(school.collection('teacherLinks').doc(authUser.uid),{staffId});
    tx.set(identityRef,{uid:authUser.uid,email,status:'pending',updatedAt:now});
    tx.set(school.collection('activity').doc(crypto.randomUUID()),{action:'create',entity:'teacher',entityId:authUser.uid,uid:r.auth.uid,role:'headteacher',actorName:headNow.displayName||headNow.email||'Head Teacher',at:new Date().toISOString(),summary:'Teacher account created for '+name});
   });
  }catch(error){
   const linked=(await db.collection('users').doc(authUser.uid).get()).exists;
   if(!linked)await admin.auth().deleteUser(authUser.uid).catch(()=>{});
   throw error;
  }
  return {uid:authUser.uid,email,temporaryPassword:password};
 }),
 activateProvisionedTeacher:call(async r=>{
  if(!r.auth)fail('unauthenticated','Sign in first.');
  const authUser=await admin.auth().getUser(r.auth.uid);
  if(authUser.disabled||!authUser.emailVerified||r.auth.token?.email_verified!==true)fail('failed-precondition','Verify your login email before opening school data.');
  return db.runTransaction(async tx=>{
   const userRef=db.collection('users').doc(r.auth.uid),u=(await tx.get(userRef)).data();
   if(!u||u.role!=='teacher'||!u.provisionedByHead||!u.schoolId||!u.staffId||!['pending','active'].includes(u.status))fail('permission-denied','This account was not created by your Head Teacher.');
   if(norm(u.email)!==norm(authUser.email))fail('failed-precondition','Your login email changed. Ask the Head Teacher to review this account.');
   if(u.status==='active')return {status:'active',schoolId:u.schoolId};
   const school=db.collection('schools').doc(u.schoolId),staff=(await tx.get(school.collection('staff').doc(u.staffId))).data();
   if(!staff||staff.userUid!==r.auth.uid)fail('failed-precondition','Your Staff link changed. Ask the Head Teacher to review it.');
   const identityRef=school.collection('identityEmails').doc(emailLockId(u.email)),identity=await tx.get(identityRef);
   if(identity.exists&&identity.data().uid!==r.auth.uid)fail('already-exists','This email is linked to another school account. Ask the Head Teacher to review it.');
   tx.update(userRef,{status:'active'});
   tx.set(identityRef,{uid:r.auth.uid,email:norm(u.email),status:'active',updatedAt:admin.firestore.FieldValue.serverTimestamp()});
   tx.set(school.collection('activity').doc(crypto.randomUUID()),{action:'activate',entity:'teacher',entityId:r.auth.uid,uid:r.auth.uid,role:'teacher',actorName:u.displayName||u.email,at:new Date().toISOString(),summary:'Head-created teacher login verified'});
   return {status:'active',schoolId:u.schoolId};
  });
 }),
 joinSchoolWithCodeSafe:call(async r=>{
  if(!r.auth)fail('unauthenticated','Sign in first.');
  if(r.auth.token?.email_verified!==true)fail('failed-precondition','Verify your login email before joining a school.');
  const code=String((r.data&&r.data.code)||'').trim().toUpperCase();
  if(!/^[A-Z0-9-]{4,32}$/.test(code))fail('invalid-argument','Enter a valid school join code.');
  const email=norm(r.auth.token&&r.auth.token.email);
  if(!email||!email.includes('@'))fail('failed-precondition','Your signed-in account must have an email address before joining a school.');
  const displayName=String((r.auth.token&&(r.auth.token.name||r.auth.token.display_name))||'').trim().slice(0,200);
  return db.runTransaction(async tx=>{
   const joinRef=db.collection('joinCodes').doc(code),joinSnap=await tx.get(joinRef);
   if(!joinSnap.exists)fail('not-found','That code was not found. Check it and try again.');
   const schoolId=String((joinSnap.data()||{}).schoolId||'');
   if(!schoolId)fail('failed-precondition','This join code is not linked to a school.');
   const school=db.collection('schools').doc(schoolId),schoolSnap=await tx.get(school);
   if(!schoolSnap.exists)fail('not-found','The school for this join code no longer exists.');
   const userRef=db.collection('users').doc(r.auth.uid),currentSnap=await tx.get(userRef),current=currentSnap.data()||{};
   if(current.role==='headteacher'&&current.status==='active')fail('failed-precondition','This account already owns a school.');
   if(current.schoolId&&['pending','active','disabled'].includes(current.status)){
    if(current.schoolId===schoolId&&current.role==='teacher'&&current.status==='pending'&&norm(current.email)===email)return {schoolId,status:'pending',alreadyPending:true};
    fail('failed-precondition','This account already has a school membership. Sign in with that membership or ask the Head Teacher to remove it first.');
   }
   const identityRef=school.collection('identityEmails').doc(emailLockId(email)),identitySnap=await tx.get(identityRef);
   if(identitySnap.exists&&identitySnap.data().uid&&identitySnap.data().uid!==r.auth.uid)fail('already-exists','This email is already linked to another SchoolHub account in this school. Sign in with the existing account or ask the Head Teacher to remove the duplicate.');
   const members=await tx.get(db.collection('users').where('schoolId','==',schoolId));
   const duplicate=members.docs.find(x=>{const m=x.data()||{};return x.id!==r.auth.uid&&['teacher','headteacher'].includes(m.role)&&['pending','active','disabled'].includes(m.status)&&norm(m.email)===email;});
   if(duplicate)fail('already-exists','This email is already linked to another SchoolHub account in this school. Sign in with the existing account or ask the Head Teacher to remove the duplicate.');
   const now=admin.firestore.FieldValue.serverTimestamp();
   tx.set(identityRef,{uid:r.auth.uid,email,status:'pending',updatedAt:now});
   tx.set(userRef,{schoolId,role:'teacher',status:'pending',assignedClassIds:[],assignedSubjectIds:[],email,displayName,createdAt:now});
   return {schoolId,status:'pending',alreadyPending:false};
  });
 }),
 getTeacherHomeSummary:call(async r=>db.runTransaction(async tx=>{
  const u=await member(tx,r),assigned=new Set(u.assignedClassIds||[]);
  const users=await tx.get(db.collection('users').where('schoolId','==',u.schoolId));
  return {teachers:users.docs.filter(x=>{const m=x.data();return m.role==='teacher'&&m.status==='active'&&(m.assignedClassIds||[]).some(id=>assigned.has(id));}).length};
 })),
 manageTeacherLifecycle:call(async r=>db.runTransaction(async tx=>{
  const h=await member(tx,r,true),d=r.data||{},id=d.teacherUid;
  if(d.expectedSchoolId!==undefined&&d.expectedSchoolId!==h.schoolId)fail('failed-precondition','Your school session changed. Reopen Manage Teachers.');
  if(typeof id!=='string'||!id||id.includes('/')||id===r.auth.uid)fail('invalid-argument','Select a teacher account.');
  const userRef=db.collection('users').doc(id),u=(await tx.get(userRef)).data();
  if(!u||u.schoolId!==h.schoolId||u.role!=='teacher'||!['pending','active','disabled'].includes(u.status))fail('failed-precondition','This teacher membership changed. Reload Manage Teachers.');
  if(u.ownerAccess?.authPending||(d.action==='remove'&&['suspended','disabled'].includes(u.ownerAccess?.status)))fail('failed-precondition','The SchoolHub owner must finish or lift this account restriction before its membership can be removed.');
  if(d.action==='save'&&u.status==='pending'){const authUser=await admin.auth().getUser(id);if(authUser.disabled||!authUser.emailVerified)fail('failed-precondition','This teacher must verify their login email before approval.');if(u.email&&norm(authUser.email)!==norm(u.email))fail('failed-precondition','The verified login email changed. Ask the teacher to sign in with the correct account.');}
  const school=db.collection('schools').doc(h.schoolId),staffSnap=await tx.get(school.collection('staff'));
  const staff=staffSnap.docs.map(x=>({id:x.id,...x.data()})),linked=staff.filter(s=>s.userUid===id),next={...u};
  const remembered=await tx.get(school.collection('teacherLinks').doc(id));
  const matching=staff.filter(s=>s.id===u.staffId||s.userUid===id||s.id===remembered.data()?.staffId|| (norm(u.email)&&norm(s.email)===norm(u.email)));
   const identityEmail=norm(u.email),identityRef=identityEmail?school.collection('identityEmails').doc(emailLockId(identityEmail)):null;
   const identitySnap=identityRef?await tx.get(identityRef):null;
   const needsIdentityGuard=d.action==='save'||d.action==='reactivate';
   if(needsIdentityGuard&&identityEmail){
    const members=await tx.get(db.collection('users').where('schoolId','==',h.schoolId));
    const duplicate=members.docs.find(x=>{const m=x.data()||{};return x.id!==id&&['teacher','headteacher'].includes(m.role)&&['pending','active','disabled'].includes(m.status)&&norm(m.email)===identityEmail;});
    if(duplicate)fail('already-exists','Another school membership already uses this email. Keep one account and remove or reject the duplicate before approving or reactivating.');
    if(identitySnap&&identitySnap.exists&&identitySnap.data().uid&&identitySnap.data().uid!==id)fail('already-exists','Another school membership already uses this email. Keep one account and remove or reject the duplicate before approving or reactivating.');
   }
  let selected=null;const subjectCreates=[];
  if(d.action==='save'){
   if(d.canCollectFees!==undefined&&typeof d.canCollectFees!=='boolean')fail('invalid-argument','Choose whether this teacher may collect fees.');
   if(d.canMarkStaffAttendance!==undefined&&typeof d.canMarkStaffAttendance!=='boolean')fail('invalid-argument','Choose whether this account may mark staff attendance.');
   const attendanceAccess=d.canMarkStaffAttendance===undefined?u.canMarkStaffAttendance===true:d.canMarkStaffAttendance===true;
   if(!Array.isArray(d.assignedClassIds)||!Array.isArray(d.assignedSubjectIds)||(!d.assignedClassIds.length&&(d.canCollectFees===undefined?u.canCollectFees!==true:d.canCollectFees!==true)&&!attendanceAccess))fail('invalid-argument','Assign at least one class or allow fee collection or staff attendance.');
   const formClassIds=d.formClassIds===undefined?(u.formClassIds||[]).filter(id=>d.assignedClassIds.includes(id)):d.formClassIds;
   if(!Array.isArray(formClassIds)||formClassIds.length>100||formClassIds.some(id=>typeof id!=='string'||!d.assignedClassIds.includes(id)))fail('invalid-argument','Form teacher classes must also be assigned classes.');
   const resolvedSubjectIds=[];
   const subjectName=value=>norm(value).normalize('NFKC').replace(/\s+/g,' ');
   let cloudSubjects=null;
   const recovery=Array.isArray(d.localSubjects)&&d.localSubjects.length<=100?d.localSubjects:[];
   for(const [field,ids] of [['classes',d.assignedClassIds],['subjects',d.assignedSubjectIds]])for(const value of new Set(ids)){
    const label=field==='classes'?'class':'subject';
    if(typeof value!=='string'||!value||value.includes('/'))fail('invalid-argument','Invalid '+label+' selection. Reopen Manage Teachers and select it again.');
    const snap=await tx.get(school.collection(field).doc(value));
    if(snap.exists){if(field==='subjects')resolvedSubjectIds.push(value);continue;}
    if(field!=='subjects'||d.confirmLocalSubjects!==true)fail('failed-precondition','A selected '+label+' is not saved in this school. Sync '+field+' first, then reopen Manage Teachers and select a saved record.');
    const local=recovery.find(item=>item&&item.id===value);
    if(!local||typeof local.name!=='string'||!local.name.trim()||local.name.trim().length>200)fail('invalid-argument','Review the name of each local subject before saving it.');
    if((await tx.get(school.collection('deletedRecords').doc('subjects__'+value))).exists)fail('failed-precondition','A selected subject was deleted from this school. Reopen Subjects and select or add the correct subject.');
    if(!cloudSubjects)cloudSubjects=(await tx.get(school.collection('subjects'))).docs.map(doc=>({...doc.data(),id:doc.id}));
    const matches=cloudSubjects.concat(subjectCreates).filter(item=>subjectName(item.name)===subjectName(local.name));
    if(matches.length>1)fail('failed-precondition','Several saved subjects have this name. Review Subjects before approving.');
    if(matches.length===1){resolvedSubjectIds.push(matches[0].id);continue;}
    const subject={id:value,name:local.name.trim(),order:Number.isSafeInteger(local.order)&&local.order>=0?local.order:cloudSubjects.length+subjectCreates.length};
    subjectCreates.push(subject);resolvedSubjectIds.push(value);
   }
   if(d.staffId)selected=staff.find(s=>s.id===d.staffId);
   else if(matching.length===1)selected=matching[0];
   else if(matching.length>1)fail('failed-precondition','Several Staff records match. Select the correct existing Staff record.');
   if(d.staffId&&!selected)fail('not-found','Staff record not found.');
   if(selected&&!teachingStaffRole(selected.role))fail('failed-precondition','Choose a Teacher, Head Teacher or Assistant Head Teacher Staff record. Correct the Staff role or unlink the existing record before saving teacher assignments.');
   if(selected&&selected.userUid&&selected.userUid!==id)fail('already-exists','That Staff record belongs to another account. Unlink it first.');
   if(linked.some(s=>!selected||s.id!==selected.id))fail('failed-precondition','This account already has another Staff link. Unlink it first.');
   if(!selected){
    const name=String(d.name||'').trim();if(!name||name.length>200)fail('invalid-argument','Enter the full Staff name.');
    if(staff.some(s=>nameKey(s.name)===nameKey(name))&&!d.confirmSimilarName)fail('failed-precondition','A similar Staff name exists. Review it before confirming a different person.');
    selected={id:crypto.randomUUID(),name,email:u.email||'',role:'Teacher',createdAt:new Date().toISOString()};
   }
   if(attendanceAccess&&String(selected.role||'').trim().toLowerCase()!=='assistant head teacher')fail('failed-precondition','Staff attendance access requires a linked Assistant Head Teacher Staff record. Choose that role in Staff first.');
   next.formClassIds=[...new Set(formClassIds)];next.staffId=selected.id;next.assignedClassIds=[...new Set(d.assignedClassIds)];next.assignedSubjectIds=[...new Set(resolvedSubjectIds)];next.canCollectFees=d.canCollectFees===undefined?u.canCollectFees===true:d.canCollectFees===true;
   next.canMarkStaffAttendance=attendanceAccess;
   // Updating assignments must not silently reactivate a disabled account.
   next.status=u.status==='pending'?'active':u.status;
  }else if(d.action==='disable'){if(u.status!=='active')fail('failed-precondition','Only approved active teachers can be disabled.');next.status='disabled';}
  else if(d.action==='reactivate'){if(u.status!=='disabled'||(!(u.assignedClassIds||[]).length&&u.canCollectFees!==true&&u.canMarkStaffAttendance!==true))fail('failed-precondition','Review assignments or delegated access before reactivating.');next.status='active';}
  else if(['unlink','remove','reject'].includes(d.action)){
   if(d.action==='reject'&&u.status!=='pending')fail('failed-precondition','Only pending requests can be rejected.');
   if(d.action==='remove'&&u.status==='pending')fail('failed-precondition','Reject pending requests instead.');
   delete next.staffId;delete next.staffLinkedAt;next.canMarkStaffAttendance=false;
   if(d.action!=='unlink'){delete next.schoolId;delete next.role;next.canCollectFees=false;next.assignedClassIds=[];next.assignedSubjectIds=[];next.formClassIds=[];next.status=d.action==='remove'?'removed':'rejected';}
  }else fail('invalid-argument','Unknown teacher action.');
  const retiringIdentities=['remove','reject'].includes(d.action)?await tx.get(school.collection('identityEmails').where('uid','==',id)):null;
  // All reads have completed; membership and both relationship ends commit together.
  for(const subject of subjectCreates)tx.create(school.collection('subjects').doc(subject.id),subject);
   if(identityRef&&(d.action==='save'||d.action==='reactivate'))tx.set(identityRef,{uid:id,email:identityEmail,status:next.status,updatedAt:admin.firestore.FieldValue.serverTimestamp()});
   if(identityRef&&d.action==='disable'&&identitySnap&&identitySnap.exists&&identitySnap.data().uid===id)tx.set(identityRef,{uid:id,email:identityEmail,status:'disabled',updatedAt:admin.firestore.FieldValue.serverTimestamp()},{merge:true});
   if(retiringIdentities)for(const identity of retiringIdentities.docs)tx.delete(school.collection('identityEmails').doc(identity.id));
  if(selected){tx.set(school.collection('staff').doc(selected.id),{...selected,userUid:id});tx.set(school.collection('teacherLinks').doc(id),{staffId:selected.id});}
  if(['unlink','remove','reject'].includes(d.action)){
   for(const s of linked)tx.set(school.collection('staff').doc(s.id),{...s,userUid:''});
   if(linked.length===1)tx.set(school.collection('teacherLinks').doc(id),{staffId:linked[0].id});
  }
  tx.set(userRef,next);
  tx.set(school.collection('activity').doc(crypto.randomUUID()),{action:d.action,entity:'teacher',entityId:id,uid:r.auth.uid,role:'headteacher',actorName:h.displayName||h.email||'Head Teacher',at:new Date().toISOString(),summary:'Teacher membership '+d.action,canCollectFees:next.canCollectFees===true,canMarkStaffAttendance:next.canMarkStaffAttendance===true});
  return {saved:true,staffId:next.staffId||null,status:next.status};
 }))};
}
module.exports={register,nameKey};
