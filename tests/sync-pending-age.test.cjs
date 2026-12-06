const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync('app-4.js','utf8');
const section=(start,end)=>source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start)));
function fixture(saved=new Map(),clock={now:1000}){
 const c={SYNC_OUTBOX_KEY:'arc_sync_outbox_v1',KEYS:{attendance:'attendance',teacherAttendance:'teacherAttendance'},syncDirtyKeys:new Map(),syncPendingSince:new Map(),syncBaseValues:new Map(),syncCorrectionReasons:new Map(),localStorage:{getItem:key=>saved.get(key)||null,setItem:(key,value)=>saved.set(key,value)},Date:class extends Date{static now(){return clock.now;}},console,stableSyncJson:JSON.stringify,updateOfflineModeBanner(){},refreshAttendanceSummaryIfVisible(){}};
 vm.createContext(c);
 vm.runInContext(section('function loadPersistentSyncOutbox()','function hasPendingPrimarySync()'),c);
 vm.runInContext(section('function markSyncDirty(','const DB ='),c);
 return {c,saved,clock};
}
test('pending age survives edits and restart, then clears only with confirmed dirty ID',()=>{
 const f=fixture();f.c.markSyncDirty('grades',{}, {report:{score:1}});
 assert.equal(f.c.syncPendingSince.get('grades').report,1000);
 f.clock.now=5000;f.c.markSyncDirty('grades',{report:{score:1}}, {report:{score:2}});
 assert.equal(f.c.syncPendingSince.get('grades').report,1000);
 const reopened=fixture(f.saved,{now:5000});assert.equal(reopened.c.syncPendingSince.get('grades').report,1000);
 reopened.c.clearSyncDirty('grades',['report']);
 assert.equal(reopened.c.syncPendingSince.has('grades'),false);
 assert.deepEqual(JSON.parse(f.saved.get('arc_sync_outbox_v1')).since,{});
});
test('older pending entries without timestamps keep unknown age',()=>{
 const saved=new Map([['arc_sync_outbox_v1',JSON.stringify({version:2,dirty:{grades:['report']},bases:{grades:{report:null}}})]]);
 const f=fixture(saved);assert.equal(f.c.syncPendingSince.has('grades'),false);
 f.c.markSyncDirty('grades',{report:{score:1}},{report:{score:2}});
 assert.equal(f.c.syncPendingSince.has('grades'),false);
});
test('attendance correction reason survives restart and clears after confirmation',()=>{
 const f=fixture();
 f.c.setAttendanceCorrectionReason('attendance','day-1','Parent corrected the date');
 f.c.markSyncDirty('attendance',{}, {'day-1':{entries:{p1:'A'}}});
 const reopened=fixture(f.saved);
 assert.equal(reopened.c.attendanceCorrectionReason('attendance','day-1'),'Parent corrected the date');
 reopened.c.clearSyncDirty('attendance',['day-1']);
 assert.equal(reopened.c.attendanceCorrectionReason('attendance','day-1'),'');
 assert.deepEqual(JSON.parse(f.saved.get('arc_sync_outbox_v1')).correctionReasons,{});
});
