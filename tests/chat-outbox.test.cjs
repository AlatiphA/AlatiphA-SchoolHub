'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../chat-outbox.js'),'utf8');
function fixture(storage=new Map()) {
  const context={window:{dispatchEvent(){},addEventListener(){}},navigator:{onLine:true},Event:class Event {},
    localStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value)}};
  vm.runInNewContext(source,context);
  return {outbox:context.window.SchoolHubChatOutbox,context,storage};
}
test('chat outbox saves offline, survives reload, and retries with the same ID',async()=>{
  const {outbox,context,storage}=fixture();
  const row=outbox.save('user','support','user','Need help');
  context.navigator.onLine=false;
  let calls=0;
  assert.equal((await outbox.deliver(row,()=>{calls++;})).offline,true);
  assert.equal(calls,0);
  const reloaded=fixture(storage);
  const saved=reloaded.outbox.list('user','support','user')[0];
  assert.equal(saved.state,'saved');
  let sentPayload;
  const result=await reloaded.outbox.deliver(saved,async payload=>{sentPayload=payload;return {data:{sent:true}};});
  assert.equal(result.sent,true);
  assert.equal(sentPayload.clientMessageId,row.id);
  assert.equal(reloaded.outbox.list('user','support','user').length,0);
});
test('failed chat send remains on device for explicit retry',async()=>{
  const {outbox}=fixture();
  const row=outbox.save('parent','parent','learner','Hello',{studentId:'learner'});
  const failed=await outbox.deliver(row,async()=>{throw Error('Network unavailable');});
  assert.equal(failed.sent,false);
  assert.equal(outbox.list('parent','parent','learner')[0].state,'failed');
  const retried=await outbox.deliver(row,async payload=>{assert.equal(payload.studentId,'learner');return {data:{sent:true}};});
  assert.equal(retried.sent,true);
  assert.equal(outbox.list('parent','parent','learner').length,0);
});
test('an unsent screenshot can be discarded from device storage',()=>{
  const {outbox}=fixture();
  const row=outbox.save('user','support','user','Private screenshot',{imageData:'secret'});
  outbox.discard(row.id);
  assert.equal(outbox.list('user','support','user').length,0);
});
