const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync('app-4.js','utf8');
const method=source.slice(source.indexOf('function pushAllFieldsNow()'),source.indexOf('async function flushPendingCloudWrites()'));
function fixture(){
  const calls=[];
  const context={sessionGeneration:1,currentUid:'head',currentSchoolId:'school',
    syncableFields:()=>[{field:'settings'},{field:'students'}],
    pushFieldToCloud:async field=>calls.push('push '+field.field),
    migrateLegacySchoolDocument:async()=>calls.push('server finalize'),
    setLastSyncedNow:()=>calls.push('confirmed'),
    isCurrentSession:(token,uid,school)=>token===context.sessionGeneration&&uid===context.currentUid&&school===context.currentSchoolId,
    schoolRef:()=>{throw Error('Unexpected direct school write');}
  };
  vm.createContext(context);vm.runInContext(method,context);
  return {context,calls};
}
test('registration uploads fields before guarded server schema finalization',async()=>{
  const {context,calls}=fixture();await context.pushAllFieldsNow();
  assert.deepEqual(calls,['push settings','push students','server finalize','confirmed']);
});
test('changed account cannot finalize the previous school',async()=>{
  const {context,calls}=fixture();context.pushFieldToCloud=async()=>{context.currentSchoolId='other';};
  await context.pushAllFieldsNow();assert.deepEqual(calls,[]);
});
