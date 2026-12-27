/* Mirrors the existing local save queues; localStorage remains the reopening fallback. */
function workerQueueAvailable(){return typeof SchoolHubSyncQueue!=='undefined'&&typeof indexedDB!=='undefined';}
async function reconcileWorkerSyncAcks(lockKey){
  if(!workerQueueAvailable()||!currentUid||!currentSchoolId)return;
  const uid=currentUid,school=currentSchoolId,acks=await SchoolHubSyncQueue.all('acks');
  for(const ack of acks){
    const job=ack.job;if(job.uid!==uid||job.schoolId!==school||job.lockKey!==lockKey)continue;
    if(currentUid!==uid||currentSchoolId!==school)return;
    if(job.field==='fees'||job.field==='operations'){
      const queue=job.field==='operations'?operationsQueueRead(lockKey):feeQueueRead(lockKey);
      if(ack.error){const item=queue.find(x=>x.request.requestId===job.data.requestId);if(item)item.error=ack.error;}
      const next=ack.error?queue:queue.filter(x=>x.request.requestId!==job.data.requestId);
      localStorage.setItem(lockKey,JSON.stringify(next));
      if(job.field==='operations'&&!ack.error){
        for(const role of ['head','teacher'])localStorage.removeItem('schoolhub_operations_cache_'+school+'_'+uid+'_'+role);
      }
    }else{
      const match=syncableFields().find(x=>x.key===job.rawKey);if(!match)continue;
      if(ack.error){syncErrors.set(job.rawKey,{message:String(ack.error),code:'background-save'});}
      else{
        const value=DB.get(job.rawKey,fieldDefault(job.field)),cleared=[],bases=syncBaseValues.get(job.rawKey)||{};
        for(const [id,sent]of Object.entries(job.sentValues)){
          if(!dirtyIdsFor(job.rawKey).includes(id))continue;
          const current=Array.isArray(value)?value.find(x=>String(x.id)===id):value?.[id];
          if(stableSyncJson(current)===stableSyncJson(sent))cleared.push(id);
          else bases[id]=sent; // Rebase only the confirmed snapshot, retaining a newer local edit.
        }
        syncBaseValues.set(job.rawKey,bases);clearSyncDirty(job.rawKey,cleared);
        if(cleared.length)syncErrors.delete(job.rawKey);
      }
    }
    // Delete the acknowledgement only after the local queue update was persisted.
    await SchoolHubSyncQueue.remove('acks',ack.id);
  }
}
function workerJob(match,id,data,kind,name,recordId,sentValues,order){
  const job={id:SchoolHubSyncQueue.id(currentUid,currentSchoolId,match.field,id),uid:currentUid,schoolId:currentSchoolId,field:match.field,rawKey:match.key,lockKey:SchoolHubSyncQueue.fieldLock(match.key),kind,name:name||'',recordId:recordId||'',data,sentValues,order};
  job.signature=JSON.stringify({data,sentValues});return job;
}
async function stageWorkerField(match,alreadyLocked=false){
  if(!workerQueueAvailable())return;
  const lockKey=SchoolHubSyncQueue.fieldLock(match.key);
  const work=async()=>{
    await reconcileWorkerSyncAcks(lockKey);
    if(!currentUid||!currentSchoolId||currentStatus!=='active'||!sessionReady||!syncableFields().some(x=>x.field===match.field&&x.key===match.key))return;
    const uid=currentUid,school=currentSchoolId,field=match.field,value=DB.get(match.key,fieldDefault(field)),bases=syncBaseValues.get(match.key)||{},order=syncableFields().findIndex(x=>x.field===field)*10000,jobs=[];
    if(['grades','attendance','teacherAttendance','remarks'].includes(field)){
      const records=dirtyKeyedRecords(match.key,value,field==='teacherAttendance'&&canMarkStaffAttendance()?null:isHeadTeacher()?null:classIdsForCloudSync());
      if(field!=='teacherAttendance'||canMarkStaffAttendance())for(const [id,record]of Object.entries(records))jobs.push(workerJob(match,id,{field,key:id,base:bases[id]||{},value:record,deletionVersion:recordDeletionVersion(field,id),...(['attendance','teacherAttendance'].includes(field)?{correctionReason:attendanceCorrectionReason(match.key,id)}:{})},'call','saveSchoolRecord','',{[id]:record},order));
    }else if(field==='settings'&&isHeadTeacher()){
      discardUneditedSetupDefaults();const clean=stripImagesForCloud('settings',value),ids=dirtyIdsFor(match.key).filter(id=>Object.hasOwn(clean,id)&&id!=='teacherName');
      if(ids.length)jobs.push(workerJob(match,'__profile__',{changes:Object.fromEntries(ids.map(id=>[id,clean[id]])),base:Object.fromEntries(ids.map(id=>[id,bases[id]??null]))},'call','saveSchoolProfile','',Object.fromEntries(ids.map(id=>[id,value[id]])),order));
    }else if(['classes','subjects','staff','students'].includes(field)){
      if(field==='students'||isHeadTeacher())for(const record of dirtyArrayRecords(match.key,value,field==='students'?classIdsForCloudSync():null)){
        const id=String(record.id),base=Object.hasOwn(bases,id)?bases[id]:null;
        jobs.push(workerJob(match,id,{field,key:id,base:base===null?null:stripImagesForCloud(field,base),value:stripImagesForCloud(field,record)},'call','saveSchoolEntity','',{[id]:record},order));
      }
    }else if(field==='schoolCalendar'&&isHeadTeacher()){
      for(const [id,record]of Object.entries(dirtyKeyedRecords(match.key,value,null)))jobs.push(workerJob(match,id,{field,key:id,base:Object.hasOwn(bases,id)?bases[id]:null,value:record},'call','saveSchoolEntity','',{[id]:record},order));
    }
    if(currentUid!==uid||currentSchoolId!==school)return;
    await SchoolHubSyncQueue.replace(uid,school,lockKey,jobs);
  };
  return alreadyLocked?work():SchoolHubSyncQueue.withLock(lockKey,work);
}
async function stageWorkerFeeQueue(alreadyLocked=false){
  if(!workerQueueAvailable()||!currentUid||!currentSchoolId||!isHeadTeacher()||!sessionReady||typeof feeQueueRead!=='function')return;
  const uid=currentUid,school=currentSchoolId,key='schoolhub_fee_queue_'+school+'_'+uid;
  const work=async()=>{
    await reconcileWorkerSyncAcks(key);if(currentUid!==uid||currentSchoolId!==school)return;
    const jobs=feeQueueRead(key).map((item,index)=>{
      const job={id:SchoolHubSyncQueue.id(uid,school,'fees',item.request.requestId),uid,schoolId:school,field:'fees',lockKey:key,kind:'call',name:'updateSchoolFees',data:item.request,error:item.error||'',order:100000+index};job.signature=JSON.stringify(item.request);return job;
    });
    await SchoolHubSyncQueue.replace(uid,school,key,jobs);
  };
  return alreadyLocked?work():SchoolHubSyncQueue.withLock(key,work);
}
async function stageWorkerOperationsQueue(alreadyLocked=false){
  if(!workerQueueAvailable()||!currentUid||!currentSchoolId||!sessionReady||typeof operationsQueueRead!=='function')return;
  const uid=currentUid,school=currentSchoolId,key='schoolhub_operations_queue_'+school+'_'+uid;
  const work=async()=>{
    await reconcileWorkerSyncAcks(key);if(currentUid!==uid||currentSchoolId!==school)return;
    const jobs=operationsQueueRead(key).map((entry,index)=>{
      const job={id:SchoolHubSyncQueue.id(uid,school,'operations',entry.request.requestId),uid,schoolId:school,field:'operations',lockKey:key,kind:'call',name:'updateSchoolOperations',data:entry.request,error:entry.error||'',order:200000+index};job.signature=JSON.stringify(entry.request);return job;
    });
    await SchoolHubSyncQueue.replace(uid,school,key,jobs);
  };
  return alreadyLocked?work():SchoolHubSyncQueue.withLock(key,work);
}
async function stagePendingWorkerSync(){
  if(!workerQueueAvailable()||!currentUid||!currentSchoolId||currentStatus!=='active'||!sessionReady)return false;
  const uid=currentUid,school=currentSchoolId;
  for(const match of syncableFields()){
    if(currentUid!==uid||currentSchoolId!==school)return false;
    await stageWorkerField(match);
  }
  await stageWorkerFeeQueue();
  await stageWorkerOperationsQueue();
  if(currentUid!==uid||currentSchoolId!==school)return false;
  await SchoolHubSyncQueue.activate(uid,school);
  return true;
}
async function runWithWorkerFieldLock(match,work){
  if(!workerQueueAvailable())return work();
  return SchoolHubSyncQueue.withLock(SchoolHubSyncQueue.fieldLock(match.key),async()=>{
    try{await reconcileWorkerSyncAcks(SchoolHubSyncQueue.fieldLock(match.key));}catch(e){console.warn('Background acknowledgements remain saved:',e);}
    try{return await work();}finally{try{await stageWorkerField(match,true);}catch(e){console.warn('Local saves remain queued for reopening:',e);}}
  });
}
function preserveSyncOnHide(){
  if(typeof requestSchoolHubBackgroundSync==='function')requestSchoolHubBackgroundSync('app-hidden');
  if(typeof runSchoolHubBackgroundSync==='function'&&navigator.onLine!==false)runSchoolHubBackgroundSync('app-hidden').catch(()=>{});
}
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='hidden')preserveSyncOnHide();
  else if(typeof runSchoolHubBackgroundSync==='function'&&currentUid&&sessionReady)runSchoolHubBackgroundSync('app-visible').catch(()=>{});
});
window.addEventListener('pagehide',preserveSyncOnHide);
function recoverVisibleSession(source){
  if(document.visibilityState==='visible'&&navigator.onLine!==false&&typeof runSchoolHubBackgroundSync==='function'&&currentUid&&sessionReady)runSchoolHubBackgroundSync(source).catch(()=>{});
}
// Focus and back/forward restoration cover devices that suspend visibility or
// connectivity events. Retry transient failures while open without relying on
// native Background Sync support or a second online event.
window.addEventListener('focus',()=>recoverVisibleSession('app-focus'));
window.addEventListener('pageshow',event=>{if(event.persisted)recoverVisibleSession('app-resume');});
// Recovery gets a quicker retry. Healthy sessions and queued-write maintenance
// retain the slower interval; hidden/offline pages are gated by recoverVisibleSession.
setInterval(()=>{
  if(offlineAuthenticatedMode)recoverVisibleSession('foreground-retry');
},10000);
setInterval(()=>{
  if(!offlineAuthenticatedMode&&typeof hasPendingSchoolHubSync==='function'&&hasPendingSchoolHubSync())recoverVisibleSession('foreground-retry');
},60000);

// Mobile browsers can miss a network transition or report it before Firebase
// is reachable. release.json is never service-worker cached, so an uncached
// response can start account verification or clear a stale offline browser
// state. This check never authorizes a queued write on its own.
let offlineProbeBusy=false,offlineProbeNextAt=0;
const OFFLINE_PROBE_REOPEN_KEY='schoolhub-connectivity-reopen-v1';
async function probeOfflineConnection(){
  if(!offlineAuthenticatedMode){
    if(navigator.onLine!==false&&!offlineAuthenticatedMode)try{sessionStorage.removeItem(OFFLINE_PROBE_REOPEN_KEY);}catch(_){}
    return false;
  }
  if(document.visibilityState!=='visible'||!currentUid||!sessionReady||offlineProbeBusy||Date.now()<offlineProbeNextAt||typeof fetch!=='function')return false;
  if(typeof offlineReconnectInProgress!=='undefined'&&offlineReconnectInProgress)return false;
  const uid=currentUid;
  offlineProbeBusy=true;offlineProbeNextAt=Date.now()+20000;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);
  try{
    const response=await fetch('./release.json?connectivity='+Date.now(),{cache:'no-store',signal:controller.signal});
    if(!response.ok)return false;
    const release=await response.json();
    if(!/^\d+\.\d+\.\d+$/.test(release?.version||'')||!/^[a-f0-9]{64}$/.test(release?.fingerprint||''))return false;
    if(navigator.onLine!==false){
      if(offlineAuthenticatedMode&&currentUid===uid&&sessionReady)await runSchoolHubBackgroundSync('online');
      return true;
    }
    if(!offlineAuthenticatedMode||document.visibilityState!=='visible'||!currentUid||!sessionReady)return false;
    // Never interrupt an unfinished form or dialog. Saved offline queues survive
    // reopening, and normal account verification still precedes their upload.
    if(window.SchoolHubAutomaticSync?.editing?.()!==false)return false;
    const previous=Number(sessionStorage.getItem(OFFLINE_PROBE_REOPEN_KEY)||0);
    if(previous&&Date.now()-previous<15*60*1000)return false;
    sessionStorage.setItem(OFFLINE_PROBE_REOPEN_KEY,String(Date.now()));
    window.location.reload();
    return true;
  }catch(_){return false;}
  finally{clearTimeout(timer);offlineProbeBusy=false;}
}
setInterval(()=>{probeOfflineConnection().catch(()=>{});},20000);
