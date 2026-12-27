const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');const client=fs.readFileSync('sync-client.js','utf8');
function fixture(){const timers=new Map(),calls=[],c={document:{visibilityState:'visible',addEventListener(){}},window:{addEventListener(){}},navigator:{onLine:true},currentUid:'u',sessionReady:true,offlineAuthenticatedMode:true,hasPendingSchoolHubSync:()=>false,runSchoolHubBackgroundSync:async s=>calls.push(s),setInterval:(fn,ms)=>timers.set(ms,fn)};vm.createContext(c);vm.runInContext(client,c);return {c,calls,timers};}
test('unverified online recovery retries at ten seconds without waiting for sixty',()=>{const f=fixture();assert(f.timers.has(10000));f.timers.get(10000)();assert.deepEqual(f.calls,['foreground-retry']);f.timers.get(60000)();assert.equal(f.calls.length,1);});
test('fast recovery timer never sends while hidden or network-offline',()=>{const f=fixture();f.c.document.visibilityState='hidden';f.timers.get(10000)();assert.equal(f.calls.length,0);f.c.document.visibilityState='visible';f.c.navigator.onLine=false;f.timers.get(10000)();assert.equal(f.calls.length,0);});
test('healthy sessions stop fast retries while queued saves retain slower maintenance',()=>{const f=fixture();f.c.offlineAuthenticatedMode=false;f.timers.get(10000)();f.timers.get(60000)();assert.equal(f.calls.length,0);f.c.hasPendingSchoolHubSync=()=>true;f.timers.get(10000)();assert.equal(f.calls.length,0);f.timers.get(60000)();assert.equal(f.calls.length,1);});
test('signed-out and not-ready sessions cannot use fast recovery',()=>{const f=fixture();f.c.currentUid=null;f.timers.get(10000)();f.c.currentUid='u';f.c.sessionReady=false;f.timers.get(10000)();assert.equal(f.calls.length,0);});
function staleBrowserFixture(){
 const storage=new Map(),calls=[],c={document:{visibilityState:'visible',addEventListener(){}},navigator:{onLine:false},currentUid:'u',sessionReady:true,offlineAuthenticatedMode:true,hasPendingSchoolHubSync:()=>false,setInterval(){},setTimeout,clearTimeout,AbortController,sessionStorage:{getItem:key=>storage.get(key)||null,setItem:(key,value)=>storage.set(key,value),removeItem:key=>storage.delete(key)},window:{addEventListener(){},location:{reload:()=>calls.push('reload')},SchoolHubAutomaticSync:{editing:()=>false}},fetch:async()=>({ok:true,json:async()=>({version:'40.1.264',fingerprint:'a'.repeat(64)})})};
 vm.createContext(c);vm.runInContext(client,c);return {c,calls,storage};
}
test('an uncached Hosting probe reopens a stale-offline idle PWA only once',async()=>{
 const f=staleBrowserFixture();assert.equal(await f.c.probeOfflineConnection(),true);assert.deepEqual(f.calls,['reload']);
 vm.runInContext('offlineProbeNextAt=0',f.c);assert.equal(await f.c.probeOfflineConnection(),false);assert.deepEqual(f.calls,['reload']);
});
test('a stale-offline probe never reopens a form in progress or a hidden app',async()=>{
 const f=staleBrowserFixture();f.c.window.SchoolHubAutomaticSync.editing=()=>true;
 assert.equal(await f.c.probeOfflineConnection(),false);assert.deepEqual(f.calls,[]);
 f.c.window.SchoolHubAutomaticSync.editing=()=>false;f.c.document.visibilityState='hidden';vm.runInContext('offlineProbeNextAt=0',f.c);
 assert.equal(await f.c.probeOfflineConnection(),false);assert.deepEqual(f.calls,[]);
});
test('a failed or untrusted Hosting probe cannot reopen the app',async()=>{
 const f=staleBrowserFixture();f.c.fetch=async()=>{throw Error('network unavailable');};
 assert.equal(await f.c.probeOfflineConnection(),false);assert.deepEqual(f.calls,[]);
 vm.runInContext('offlineProbeNextAt=0',f.c);f.c.fetch=async()=>({ok:true,json:async()=>({version:'40.1.264',fingerprint:'invalid'})});
 assert.equal(await f.c.probeOfflineConnection(),false);assert.deepEqual(f.calls,[]);
});
test('reachable Hosting starts verified recovery even when the browser missed its online event',async()=>{
 const f=staleBrowserFixture();f.c.navigator.onLine=true;
 f.c.runSchoolHubBackgroundSync=async source=>f.calls.push(source);
 assert.equal(await f.c.probeOfflineConnection(),true);
 assert.deepEqual(f.calls,['online']);
});
