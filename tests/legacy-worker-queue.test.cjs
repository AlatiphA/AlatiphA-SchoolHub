const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

function queueFixture(){
  const stores=new Map();
  const db={objectStoreNames:{contains:name=>stores.has(name)},createObjectStore(name){stores.set(name,new Map());},transaction(){
    const tx={objectStore:name=>({
      put:value=>stores.get(name).set(value.id,value),
      delete:id=>stores.get(name).delete(id),
      getAll(){const request={};queueMicrotask(()=>{request.result=[...stores.get(name).values()];request.onsuccess?.({target:request});});return request;}
    })};
    setTimeout(()=>tx.oncomplete?.(),0);
    return tx;
  }};
  const indexedDB={open(){const request={result:db};queueMicrotask(()=>{request.onupgradeneeded?.();request.onsuccess?.();});return request;}};
  const self={indexedDB,navigator:{}};
  vm.runInNewContext(fs.readFileSync('sync-queue.js','utf8'),{self,indexedDB,navigator:self.navigator,Promise,Map,JSON,setTimeout,queueMicrotask});
  return {queue:self.SchoolHubSyncQueue,stores};
}

test('reopening retains an IndexedDB-only legacy record until a matching guarded save replaces it',async()=>{
  const {queue,stores}=queueFixture();
  const old={id:'student',uid:'u',schoolId:'s',lockKey:'students',kind:'upsert',field:'students',data:{id:'p',name:'Saved locally'},sentValues:{p:{id:'p',name:'Saved locally'}},signature:'old'};
  await queue.put('jobs',old);
  await queue.replace('u','s','students',[]);
  assert.equal(stores.get('jobs').get('student').data.name,'Saved locally');
  const guarded={...old,kind:'call',name:'saveSchoolEntity',signature:'new',data:{field:'students',key:'p',base:null,value:old.data}};
  await queue.replace('u','s','students',[guarded]);
  assert.equal(stores.get('jobs').get('student').name,'saveSchoolEntity');
  assert.equal(stores.get('jobs').size,1);
});

test('a newer local snapshot cannot silently replace a different legacy saved edit',async()=>{
  const {queue,stores}=queueFixture();
  const old={id:'student',uid:'u',schoolId:'s',lockKey:'students',kind:'upsert',field:'students',data:{id:'p',name:'Older edit'},sentValues:{p:{id:'p',name:'Older edit'}},signature:'old'};
  await queue.put('jobs',old);
  await queue.replace('u','s','students',[{...old,kind:'call',name:'saveSchoolEntity',signature:'new',sentValues:{p:{id:'p',name:'Newer edit'}}}]);
  assert.equal(stores.get('jobs').size,2);
  assert([...stores.get('jobs').values()].some(job=>job.kind==='upsert'&&job.data.name==='Older edit'&&job.error));
  await queue.replace('u','s','students',[]);
  assert([...stores.get('jobs').values()].some(job=>job.kind==='upsert'&&job.data.name==='Older edit'));
});
