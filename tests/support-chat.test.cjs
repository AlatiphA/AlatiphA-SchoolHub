'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {register}=require('../functions/support-chat');
class HttpsError extends Error{constructor(code,message){super(message);this.code=code;}}
function fixture(){
  const records=new Map([['schools/school',{profile:{schoolName:'Example School'}}],['users/head',{schoolId:'school',role:'headteacher',status:'active',displayName:'Head'}],['users/teacher',{schoolId:'school',role:'teacher',status:'active'}],['users/parent',{schoolId:'school',role:'parent',status:'active',email:'parent@example.com'}],['users/disabled',{schoolId:'school',role:'teacher',status:'disabled'}]]);
  const files=new Map();
  const accounts={head:{email:'head@example.com',emailVerified:true},teacher:{email:'teacher@example.com',emailVerified:true},parent:{email:'parent@example.com',emailVerified:true},disabled:{email:'disabled@example.com',emailVerified:true},owner:{email:'owner@example.com',emailVerified:true,customClaims:{schoolhubOwner:true}}};
  let serial=0;
  const snap=path=>({id:path.split('/').at(-1),exists:records.has(path),data:()=>records.get(path)});
  const doc=path=>({id:path.split('/').at(-1),path,get:async()=>snap(path),collection:name=>collection(`${path}/${name}`)});
  const collection=path=>({doc:id=>doc(`${path}/${id||'m'+ ++serial}`),orderBy(){this.descending=true;return this;},limit(){return this;},async get(){const keys=[...records.keys()].filter(key=>key.startsWith(path+'/')&&key.split('/').length===path.split('/').length+1);return {docs:(this.descending?keys.reverse():keys).map(snap)};}});
  const db={collection,async runTransaction(fn){const writes=[];await fn({get:ref=>Promise.resolve(snap(ref.path)),set:(ref,value,opts)=>writes.push([ref.path,value,opts?.merge]),create:(ref,value)=>writes.push([ref.path,value,false])});for(const [path,value,merge] of writes)records.set(path,merge?{...(records.get(path)||{}),...value}:value);}};
  const handlers=register({db,onCall:(_options,handler)=>handler,HttpsError,admin:{auth:()=>({getUser:async uid=>accounts[uid]}),firestore:{FieldValue:{serverTimestamp:()=>({toMillis:()=>Date.now()})}},storage:()=>({bucket:()=>({file:path=>({save:async(bytes,options)=>{if(files.has(path)){const error=Error('Exists');error.code=412;throw error;}files.set(path,{bytes,metadata:options.metadata});},getMetadata:async()=>[{metadata:files.get(path)?.metadata?.metadata||{}}],download:async()=>[files.get(path).bytes]})})})}});
  const req=(uid,data={},token={})=>({auth:{uid,token:{email_verified:true,email:accounts[uid]?.email,schoolhubOwner:uid==='owner',...token}},data});
  return {handlers,req,records,files};
}
test('school user can message support and owner can reply in the same conversation',async()=>{
  const {handlers,req}=fixture();
  await handlers.sendSupportChatMessage(req('head',{text:'Need help with reports'}));
  const inbox=await handlers.listSupportChats(req('owner'));
  assert.equal(inbox.threads[0].uid,'head');
  assert.equal(inbox.threads[0].schoolName,'Example School');
  await handlers.sendSupportChatMessage(req('owner',{uid:'head',text:'Open Reports and choose a learner.'}));
  const chat=await handlers.getSupportChat(req('head'));
  assert.deepEqual(chat.messages.map(row=>row.senderUid),['head','owner']);
});
test('support chat rejects another user, disabled account, unverified account and forged owner claim',async()=>{
  const {handlers,req}=fixture();
  await handlers.sendSupportChatMessage(req('head',{text:'My own request'}));
  const other=await handlers.getSupportChat(req('teacher',{uid:'head'}));
  assert.equal(other.uid,'teacher');
  assert.deepEqual(other.messages,[]);
  await assert.rejects(handlers.listSupportChats(req('teacher')),error=>error.code==='permission-denied');
  await assert.rejects(handlers.getSupportChat(req('disabled')),error=>error.code==='permission-denied');
  await assert.rejects(handlers.getSupportChat(req('head',{}, {email_verified:false})),error=>error.code==='failed-precondition');
  await assert.rejects(handlers.listSupportChats(req('head',{}, {schoolhubOwner:true})),error=>error.code==='permission-denied');
  await assert.rejects(handlers.sendSupportChatMessage(req('parent',{text:'\u0000'})),error=>error.code==='invalid-argument');
});
test('support unread counters follow each recipient and clear on cloud open',async()=>{
  const {handlers,req,records}=fixture();
  await handlers.sendSupportChatMessage(req('head',{text:'First question'}));
  assert.equal((await handlers.listSupportChats(req('owner'))).threads[0].unreadCount,1);
  records.get('supportThreads/head').lastSentAtMs=0;
  await handlers.sendSupportChatMessage(req('head',{text:'Second question'}));
  assert.equal((await handlers.listSupportChats(req('owner'))).threads[0].unreadCount,2);
  await handlers.getSupportChat(req('owner',{uid:'head'}));
  assert.equal((await handlers.listSupportChats(req('owner'))).threads[0].unreadCount,0);
  await handlers.sendSupportChatMessage(req('owner',{uid:'head',text:'Here is the answer'}));
  assert.equal(records.get('supportThreads/head').userUnread,1);
  await handlers.getSupportChat(req('head'));
  assert.equal(records.get('supportThreads/head').userUnread,0);
});
test('support retries are idempotent and read state changes only when recipient opens',async()=>{
  const {handlers,req,records}=fixture();
  const payload={text:'Please help',clientMessageId:'retry_1'};
  await handlers.sendSupportChatMessage(req('head',payload));
  const path='supportThreads/head/messages/head_retry_1';
  assert.ok(records.has(path));
  assert.equal(records.get('supportThreads/head').ownerReadAtMs,undefined);
  await handlers.sendSupportChatMessage(req('head',payload));
  assert.equal(records.get('supportThreads/head').ownerUnread,1);
  await assert.rejects(handlers.sendSupportChatMessage(req('head',{...payload,text:'Changed text'})),error=>error.code==='already-exists');
  await handlers.getSupportChat(req('owner',{uid:'head'}));
  assert.ok(records.get('supportThreads/head').ownerReadAtMs>=records.get(path).createdAtMs);
});
test('private Support screenshot can be viewed only by its user and owner',async()=>{
  const {handlers,req,records,files}=fixture();
  const bytes=Buffer.from([0xff,0xd8,0xff,0x01,0x02,0xff,0xd9]);
  const payload={text:'See this error',clientMessageId:'screenshot_1',imageData:bytes.toString('base64')};
  await handlers.sendSupportChatMessage(req('head',payload));
  assert.equal(files.size,1);
  assert.deepEqual([...files.keys()],['support-chat/head/head_screenshot_1.jpg']);
  const messageId='head_screenshot_1';
  assert.equal(records.get(`supportThreads/head/messages/${messageId}`).hasScreenshot,true);
  const owner=await handlers.getSupportChat(req('owner',{uid:'head'}));
  assert.equal(owner.messages[0].hasScreenshot,true);
  assert.equal(owner.messages[0].imageData,undefined);
  assert.equal((await handlers.getSupportChatScreenshot(req('owner',{uid:'head',messageId}))).imageData,payload.imageData);
  assert.equal((await handlers.getSupportChatScreenshot(req('head',{messageId}))).imageData,payload.imageData);
  await assert.rejects(handlers.getSupportChatScreenshot(req('teacher',{uid:'head',messageId})),error=>error.code==='not-found');
  await handlers.sendSupportChatMessage(req('head',payload));
  assert.equal(files.size,1);
  assert.equal(records.get('supportThreads/head').ownerUnread,0);
  await assert.rejects(handlers.sendSupportChatMessage(req('head',{...payload,imageData:Buffer.from([0xff,0xd8,0xff,0x09,0xff,0xd9]).toString('base64')})),error=>error.code==='already-exists');
});
test('Support screenshot rejects non-JPEG and oversized data',async()=>{
  const {handlers,req}=fixture();
  await assert.rejects(handlers.sendSupportChatMessage(req('head',{text:'Bad',imageData:Buffer.from('not a photo').toString('base64')})),error=>error.code==='invalid-argument');
  await assert.rejects(handlers.sendSupportChatMessage(req('head',{text:'Huge',imageData:'A'.repeat(1400001)})),error=>error.code==='invalid-argument');
});
