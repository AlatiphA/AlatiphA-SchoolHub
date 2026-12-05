'use strict';
const {createHash}=require('node:crypto');

function register({onCall,HttpsError,db,admin}) {
  const call=handler=>onCall({region:'us-central1',invoker:'public',timeoutSeconds:60},handler);
  const fail=(code,message)=>{throw new HttpsError(code,message);};
  const validId=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
  const millis=value=>typeof value?.toMillis==='function'?value.toMillis():0;
  async function identity(req) {
    if(!req.auth)fail('unauthenticated','Sign in to contact SchoolHub Support.');
    if(req.auth.token?.email_verified!==true)fail('failed-precondition','Verify your email before using Support chat.');
    const account=await admin.auth().getUser(req.auth.uid);
    if(account.disabled||!account.emailVerified)fail('permission-denied','An active, verified account is required.');
    if(account.customClaims?.schoolhubOwner===true)return {uid:req.auth.uid,role:'owner',name:'SchoolHub Support',email:account.email||''};
    const user=(await db.collection('users').doc(req.auth.uid).get()).data();
    if(!user||user.status!=='active'||!validId(user.schoolId)||!['headteacher','teacher','parent'].includes(user.role))fail('permission-denied','An active school or linked parent account is required.');
    if(user.role==='parent'&&String(user.email||'').toLowerCase()!==String(account.email||'').toLowerCase())fail('permission-denied','Your parent email must match your verified account.');
    return {uid:req.auth.uid,role:user.role,name:String(user.displayName||account.displayName||account.email||'SchoolHub user').slice(0,120),email:account.email||'',schoolId:user.schoolId};
  }
  const thread=uid=>db.collection('supportThreads').doc(uid);
  const messages=ref=>ref.collection('messages');
  const serialize=doc=>{const row=doc.data()||{};return {id:doc.id,text:String(row.text||'').slice(0,2000),senderUid:String(row.senderUid||''),senderName:String(row.senderName||'').slice(0,120),createdAt:millis(row.createdAt),createdAtMs:Number(row.createdAtMs||0),hasScreenshot:row.hasScreenshot===true};};
  const unread=(data,key,legacyUnread)=>Number.isFinite(data?.[key])?Math.max(0,Math.min(999,Math.floor(data[key]))):(legacyUnread?1:0);
  const screenshotPath=(uid,id)=>`support-chat/${uid}/${id}.jpg`;
  const schoolNameCache=new Map();
  async function schoolName(id){
    if(!validId(id))return '';
    const cached=schoolNameCache.get(id),now=Date.now();
    if(cached&&cached.until>now)return cached.name;
    const snap=await db.collection('schools').doc(id).get();
    const name=String(snap.data()?.profile?.schoolName||'').slice(0,120);
    schoolNameCache.set(id,{name,until:now+10*60*1000});
    return name;
  }
  function screenshot(value){
    if(value===undefined||value===null||value==='')return null;
    if(typeof value!=='string'||value.length>1400000||!(/^[A-Za-z0-9+/]+={0,2}$/).test(value))fail('invalid-argument','Choose a JPEG screenshot under 900 KB.');
    const bytes=Buffer.from(value,'base64');
    if(!bytes.length||bytes.length>900000||bytes[0]!==0xff||bytes[1]!==0xd8||bytes[2]!==0xff||bytes.at(-2)!==0xff||bytes.at(-1)!==0xd9)fail('invalid-argument','Choose a valid JPEG screenshot under 900 KB.');
    return {bytes,sha:createHash('sha256').update(bytes).digest('hex')};
  }
  const getSupportChat=call(async req=>{
    const user=await identity(req),uid=user.role==='owner'?req.data?.uid:user.uid;
    if(!validId(uid))fail('invalid-argument','Choose a support conversation.');
    if(user.role!=='owner'&&uid!==user.uid)fail('permission-denied','You can open only your own support conversation.');
    const ref=thread(uid),snap=await ref.get();
    if(user.role==='owner'&&!snap.exists)fail('not-found','Support conversation not found.');
    const rows=snap.exists?(await messages(ref).orderBy('createdAt','desc').limit(100).get()).docs.reverse().map(serialize):[];
    if(snap.exists)await db.runTransaction(async tx=>{
      const current=await tx.get(ref);
      const newestSeen=Math.max(0,...rows.map(row=>Number(row.createdAtMs||0)));
      if(current.exists&&rows.length&&(!newestSeen||newestSeen>=Number(snap.data()?.lastSentAtMs||0))&&current.data()?.lastSentAtMs===snap.data()?.lastSentAtMs&&current.data()?.lastSenderUid===snap.data()?.lastSenderUid)tx.set(ref,{[user.role==='owner'?'ownerUnread':'userUnread']:0,[user.role==='owner'?'ownerReadAtMs':'userReadAtMs']:Number(snap.data()?.lastSentAtMs||0)},{merge:true});
    });
    return {uid,hasThread:snap.exists,messages:rows,contactEmail:snap.data()?.email||user.email,recipientReadAtMs:Number(snap.data()?.[user.role==='owner'?'userReadAtMs':'ownerReadAtMs']||0)};
  });
  const listSupportChats=call(async req=>{
    const user=await identity(req);
    if(user.role!=='owner')fail('permission-denied','Owner access is required.');
    const snap=await db.collection('supportThreads').orderBy('updatedAt','desc').limit(100).get();
    const ids=[...new Set(snap.docs.map(doc=>doc.data().schoolId).filter(validId))];
    const names=new Map(await Promise.all(ids.map(async id=>[id,await schoolName(id)])));
    return {threads:snap.docs.map(doc=>({uid:doc.id,name:String(doc.data().name||'SchoolHub user').slice(0,120),email:String(doc.data().email||'').slice(0,254),schoolId:String(doc.data().schoolId||''),schoolName:names.get(doc.data().schoolId)||'',role:String(doc.data().role||''),lastMessage:String(doc.data().lastMessage||'').slice(0,100),updatedAt:millis(doc.data().updatedAt),unreadCount:unread(doc.data(),'ownerUnread',doc.data().lastSenderUid===doc.id)}))};
  });
  const sendSupportChatMessage=call(async req=>{
    const user=await identity(req),text=String(req.data?.text||'').trim(),image=screenshot(req.data?.imageData);
    if(!text||text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))fail('invalid-argument','Enter a message of up to 2,000 characters.');
    const uid=user.role==='owner'?req.data?.uid:user.uid;
    if(!validId(uid))fail('invalid-argument','Choose a support conversation.');
    const clientMessageId=req.data?.clientMessageId;
    if(clientMessageId!==undefined&&!validId(clientMessageId))fail('invalid-argument','Invalid message retry ID.');
    const ref=thread(uid),msg=clientMessageId?messages(ref).doc(`${user.uid}_${clientMessageId}`):messages(ref).doc(),now=Date.now();
    const duplicate=await msg.get();
    if(duplicate.exists){
      if(duplicate.data()?.senderUid!==user.uid||duplicate.data()?.text!==text||Boolean(duplicate.data()?.hasScreenshot)!==Boolean(image)||image&&duplicate.data()?.screenshotSha!==image.sha)fail('already-exists','This retry ID belongs to another message.');
      return {sent:true,id:msg.id};
    }
    if(image){
      const preflight=await ref.get(),prior=preflight.data()||{};
      if(user.role==='owner'&&!preflight.exists)fail('not-found','Support conversation not found.');
      if(preflight.exists&&prior.lastSenderUid===user.uid&&now-Number(prior.lastSentAtMs||0)<2000)fail('resource-exhausted','Wait a moment before sending another message.');
      const file=admin.storage().bucket().file(screenshotPath(uid,msg.id));
      try{await file.save(image.bytes,{contentType:'image/jpeg',resumable:false,preconditionOpts:{ifGenerationMatch:0},metadata:{cacheControl:'private, no-store',metadata:{schoolhubSha256:image.sha}}});}
      catch(error){
        if(Number(error.code)!==412)fail('unavailable','Screenshot upload failed. Retry this message.');
        const [meta]=await file.getMetadata();
        if(meta.metadata?.schoolhubSha256!==image.sha)fail('already-exists','This retry ID belongs to another screenshot.');
      }
    }
    await db.runTransaction(async tx=>{
      const previous=await tx.get(ref),data=previous.data()||{};
      const existing=clientMessageId?await tx.get(msg):null;
      if(existing?.exists){if(existing.data()?.senderUid!==user.uid||existing.data()?.text!==text||Boolean(existing.data()?.hasScreenshot)!==Boolean(image)||image&&existing.data()?.screenshotSha!==image.sha)fail('already-exists','This retry ID belongs to another message.');return;}
      if(user.role==='owner'&&!previous.exists)fail('not-found','Support conversation not found.');
      if(previous.exists&&data.lastSenderUid===user.uid&&now-Number(data.lastSentAtMs||0)<2000)fail('resource-exhausted','Wait a moment before sending another message.');
      const unreadKey=user.role==='owner'?'userUnread':'ownerUnread';
      const legacyUnread=user.role==='owner'?Boolean(data.lastSenderUid&&data.lastSenderUid!==uid):data.lastSenderUid===uid;
      tx.set(ref,{name:user.role==='owner'?data.name:user.name,email:user.role==='owner'?data.email:user.email,schoolId:user.role==='owner'?data.schoolId:user.schoolId,role:user.role==='owner'?data.role:user.role,lastMessage:text.slice(0,100),lastSenderUid:user.uid,lastSentAtMs:now,[unreadKey]:Math.min(999,unread(data,unreadKey,legacyUnread)+1),updatedAt:admin.firestore.FieldValue.serverTimestamp(),...(previous.exists?{}:{createdAt:admin.firestore.FieldValue.serverTimestamp()})},{merge:true});
      tx.create(msg,{senderUid:user.uid,senderName:user.name,senderRole:user.role,text,hasScreenshot:Boolean(image),...(image?{screenshotSha:image.sha,screenshotBytes:image.bytes.length}:{}),createdAtMs:now,createdAt:admin.firestore.FieldValue.serverTimestamp()});
    });
    return {sent:true,id:msg.id};
  });
  const getSupportChatScreenshot=call(async req=>{
    const user=await identity(req),uid=user.role==='owner'?req.data?.uid:user.uid,id=req.data?.messageId;
    if(!validId(uid)||!validId(id))fail('invalid-argument','Choose a Support screenshot.');
    const snap=await messages(thread(uid)).doc(id).get();
    if(!snap.exists||snap.data()?.hasScreenshot!==true)fail('not-found','Screenshot not found.');
    const [bytes]=await admin.storage().bucket().file(screenshotPath(uid,id)).download();
    if(bytes.length>900000||createHash('sha256').update(bytes).digest('hex')!==snap.data().screenshotSha)fail('data-loss','Screenshot could not be verified.');
    return {mime:'image/jpeg',imageData:bytes.toString('base64')};
  });
  return {getSupportChat,listSupportChats,sendSupportChatMessage,getSupportChatScreenshot};
}
module.exports={register};
