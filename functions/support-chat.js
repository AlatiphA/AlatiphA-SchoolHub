'use strict';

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
  const serialize=doc=>{const row=doc.data()||{};return {id:doc.id,text:String(row.text||'').slice(0,2000),senderUid:String(row.senderUid||''),senderName:String(row.senderName||'').slice(0,120),createdAt:millis(row.createdAt),createdAtMs:Number(row.createdAtMs||0)};};
  const unread=(data,key,legacyUnread)=>Number.isFinite(data?.[key])?Math.max(0,Math.min(999,Math.floor(data[key]))):(legacyUnread?1:0);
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
    return {threads:snap.docs.map(doc=>({uid:doc.id,name:String(doc.data().name||'SchoolHub user').slice(0,120),email:String(doc.data().email||'').slice(0,254),schoolId:String(doc.data().schoolId||''),role:String(doc.data().role||''),lastMessage:String(doc.data().lastMessage||'').slice(0,100),updatedAt:millis(doc.data().updatedAt),unreadCount:unread(doc.data(),'ownerUnread',doc.data().lastSenderUid===doc.id)}))};
  });
  const sendSupportChatMessage=call(async req=>{
    const user=await identity(req),text=String(req.data?.text||'').trim();
    if(!text||text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text))fail('invalid-argument','Enter a message of up to 2,000 characters.');
    const uid=user.role==='owner'?req.data?.uid:user.uid;
    if(!validId(uid))fail('invalid-argument','Choose a support conversation.');
    const clientMessageId=req.data?.clientMessageId;
    if(clientMessageId!==undefined&&!validId(clientMessageId))fail('invalid-argument','Invalid message retry ID.');
    const ref=thread(uid),msg=clientMessageId?messages(ref).doc(`${user.uid}_${clientMessageId}`):messages(ref).doc(),now=Date.now();
    await db.runTransaction(async tx=>{
      const previous=await tx.get(ref),data=previous.data()||{};
      const existing=clientMessageId?await tx.get(msg):null;
      if(existing?.exists){if(existing.data()?.senderUid!==user.uid||existing.data()?.text!==text)fail('already-exists','This retry ID belongs to another message.');return;}
      if(user.role==='owner'&&!previous.exists)fail('not-found','Support conversation not found.');
      if(previous.exists&&data.lastSenderUid===user.uid&&now-Number(data.lastSentAtMs||0)<2000)fail('resource-exhausted','Wait a moment before sending another message.');
      const unreadKey=user.role==='owner'?'userUnread':'ownerUnread';
      const legacyUnread=user.role==='owner'?Boolean(data.lastSenderUid&&data.lastSenderUid!==uid):data.lastSenderUid===uid;
      tx.set(ref,{name:user.role==='owner'?data.name:user.name,email:user.role==='owner'?data.email:user.email,schoolId:user.role==='owner'?data.schoolId:user.schoolId,role:user.role==='owner'?data.role:user.role,lastMessage:text.slice(0,100),lastSenderUid:user.uid,lastSentAtMs:now,[unreadKey]:Math.min(999,unread(data,unreadKey,legacyUnread)+1),updatedAt:admin.firestore.FieldValue.serverTimestamp(),...(previous.exists?{}:{createdAt:admin.firestore.FieldValue.serverTimestamp()})},{merge:true});
      tx.create(msg,{senderUid:user.uid,senderName:user.name,senderRole:user.role,text,createdAtMs:now,createdAt:admin.firestore.FieldValue.serverTimestamp()});
    });
    return {sent:true,id:msg.id};
  });
  return {getSupportChat,listSupportChats,sendSupportChatMessage};
}
module.exports={register};
