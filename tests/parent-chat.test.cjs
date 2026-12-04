'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { register } = require('../functions/parent-chat');

class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
function fixture() {
  const records = new Map([
    ['users/head', { schoolId:'s', role:'headteacher', status:'active', email:'head@example.com' }],
    ['users/teacher', { schoolId:'s', role:'teacher', status:'active', assignedClassIds:['c1'] }],
    ['users/parent', { schoolId:'s', role:'parent', status:'active', email:'parent@example.com' }],
    ['schools/s/students/p1', { name:'Learner One', classId:'c1', isActive:true }],
    ['schools/s/students/p2', { name:'Learner Two', classId:'c2', isActive:true }],
    ['schools/s/parentPortalAccess/parent', { studentIds:['p1','p2'] }]
  ]);
  let serial = 0;
  const snap = path => ({ id:path.split('/').at(-1), exists:records.has(path), data:()=>records.get(path) });
  const doc = path => ({ path, collection:name=>collection(`${path}/${name}`), get:async()=>snap(path) });
  const collection = path => ({
    doc(id) { return doc(`${path}/${id || 'm' + ++serial}`); },
    orderBy() { return this; }, limit() { return this; },
    async get() { return { docs:[...records.keys()].filter(key=>key.startsWith(`${path}/`) && key.split('/').length===path.split('/').length+1).map(snap) }; }
  });
  const db = {
    collection,
    async runTransaction(fn) {
      const writes=[];
      const tx={ get:ref=>Promise.resolve(snap(ref.path)), set:(ref,value,opts)=>writes.push([ref.path,value,opts?.merge]),
        create:(ref,value)=>writes.push([ref.path,value,false]) };
      const result=await fn(tx);
      for(const [path,value,merge] of writes) records.set(path,merge?{...(records.get(path)||{}),...value}:value);
      return result;
    }
  };
  const handlers=register({ db, onCall:(_options,fn)=>fn, HttpsError,
    admin:{firestore:{FieldValue:{serverTimestamp:()=>Date.now()}}} });
  const req=(uid,data={},token={})=>({auth:{uid,token:{email_verified:true,email:uid==='parent'?'parent@example.com':uid+'@example.com',...token}},data});
  return {records,handlers,req};
}

test('linked parent and assigned school staff can exchange learner chat messages',async()=>{
  const {handlers,req}=fixture();
  await handlers.sendParentChatMessage(req('parent',{studentId:'p1',text:'How is my learner?'}));
  const school=await handlers.getParentChat(req('teacher',{expectedSchoolId:'s',studentId:'p1',parentUid:'parent'}));
  assert.equal(school.messages[0].text,'How is my learner?');
  await handlers.sendParentChatMessage(req('head',{expectedSchoolId:'s',studentId:'p1',parentUid:'parent',text:'Doing well.'}));
  const parent=await handlers.getParentChat(req('parent',{studentId:'p1'}));
  assert.equal(parent.messages.length,2);
});

test('chat denies an unassigned teacher, changed parent email and revoked learner link',async()=>{
  const {records,handlers,req}=fixture();
  await assert.rejects(handlers.sendParentChatMessage(req('teacher',{expectedSchoolId:'s',studentId:'p2',parentUid:'parent',text:'No access'})),error=>error.code==='permission-denied');
  await assert.rejects(handlers.getParentChat(req('parent',{studentId:'p1'},{email:'other@example.com'})),error=>error.code==='permission-denied');
  records.set('schools/s/parentPortalAccess/parent',{studentIds:[]});
  await assert.rejects(handlers.sendParentChatMessage(req('parent',{studentId:'p1',text:'No access'})),error=>error.code==='permission-denied');
});
test('staff inbox lists only linked learners in the teacher’s assigned classes',async()=>{
  const {handlers,req}=fixture();
  const head=await handlers.listParentChats(req('head',{expectedSchoolId:'s'}));
  const teacher=await handlers.listParentChats(req('teacher',{expectedSchoolId:'s'}));
  assert.deepEqual(head.chats.map(chat=>chat.studentId),['p1','p2']);
  assert.deepEqual(teacher.chats.map(chat=>chat.studentId),['p1']);
});
test('parent chat unread counters follow parent and shared school inbox',async()=>{
  const {records,handlers,req}=fixture();
  await handlers.sendParentChatMessage(req('parent',{studentId:'p1',text:'First question'}));
  const staffArgs={expectedSchoolId:'s',studentId:'p1',parentUid:'parent'};
  assert.equal((await handlers.listParentChats(req('teacher',{expectedSchoolId:'s'}))).chats[0].unreadCount,1);
  records.get('schools/s/parentChats/parent__p1').lastSentAtMs=0;
  await handlers.sendParentChatMessage(req('parent',{studentId:'p1',text:'Second question'}));
  assert.equal((await handlers.listParentChats(req('head',{expectedSchoolId:'s'}))).chats.find(row=>row.studentId==='p1').unreadCount,2);
  await handlers.getParentChat(req('teacher',staffArgs));
  assert.equal((await handlers.listParentChats(req('head',{expectedSchoolId:'s'}))).chats.find(row=>row.studentId==='p1').unreadCount,0);
  await handlers.sendParentChatMessage(req('head',{...staffArgs,text:'Here is an answer'}));
  assert.equal((await handlers.listParentChats(req('parent'))).chats.find(row=>row.studentId==='p1').unreadCount,1);
  await handlers.getParentChat(req('parent',{studentId:'p1'}));
  assert.equal((await handlers.listParentChats(req('parent'))).chats.find(row=>row.studentId==='p1').unreadCount,0);
});
test('parent chat retry does not duplicate and school read marker follows opening',async()=>{
  const {records,handlers,req}=fixture();
  const payload={studentId:'p1',text:'Can you call me?',clientMessageId:'retry_1'};
  await handlers.sendParentChatMessage(req('parent',payload));
  const path='schools/s/parentChats/parent__p1/messages/parent_retry_1';
  assert.ok(records.has(path));
  assert.equal(records.get('schools/s/parentChats/parent__p1').schoolReadAtMs,undefined);
  await handlers.sendParentChatMessage(req('parent',payload));
  assert.equal(records.get('schools/s/parentChats/parent__p1').schoolUnread,1);
  await assert.rejects(handlers.sendParentChatMessage(req('parent',{...payload,text:'Different text'})),error=>error.code==='already-exists');
  await handlers.getParentChat(req('teacher',{expectedSchoolId:'s',studentId:'p1',parentUid:'parent'}));
  assert.ok(records.get('schools/s/parentChats/parent__p1').schoolReadAtMs>=records.get(path).createdAtMs);
});
