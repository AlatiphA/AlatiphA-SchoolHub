const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const crypto=require('node:crypto');
const vm=require('node:vm');

const source=fs.readFileSync('sw.js','utf8');
const origin='https://school.test/';

function worker(fetchAsset){
  const handlers={},stores=new Map(),deleted=[],messages=[],attempts=new Map();
  let skipped=0;
  const href=value=>new URL(value?.url||value,origin).href;
  const cache=name=>{
    if(!stores.has(name))stores.set(name,new Map());
    const entries=stores.get(name);
    return {
      put:async(key,response)=>entries.set(href(key),response.clone()),
      match:async key=>entries.get(href(key))?.clone(),
      keys:async()=>[...entries.keys()].map(url=>new Request(url))
    };
  };
  stores.set('schoolhub-cache-previous',new Map([[origin+'index.html',new Response('previous release')]]));
  const context={
    URL,Map,Request,Response,AbortController,setTimeout,clearTimeout,
    self:{location:{origin:origin.slice(0,-1),href:origin+'sw.js'},registration:{active:{state:'activated'}},
      addEventListener:(name,handler)=>{const previous=handlers[name];handlers[name]=previous?event=>{previous(event);handler(event);}:handler;},skipWaiting:async()=>{skipped++;},
      clients:{matchAll:async()=>[{url:origin+'index.html',postMessage:message=>messages.push(message)}]}},
    caches:{open:async name=>cache(name),keys:async()=>[...stores.keys()],delete:async name=>{deleted.push(name);return stores.delete(name);}},
    fetch:async request=>{
      const url=request.url,count=(attempts.get(url)||0)+1;attempts.set(url,count);
      return fetchAsset?fetchAsset(url,count):new Response('cached file');
    }
  };
  vm.createContext(context);vm.runInContext(source,context);
  const required=vm.runInContext('REQUIRED_SHELL',context);
  const cacheName=vm.runInContext('CACHE_NAME',context);
  async function install(){let pending;handlers.install({waitUntil:promise=>{pending=promise;}});return pending;}
  async function status(){let pending,reply;handlers.message({data:{type:'GET_SHELL_STATUS'},source:{url:origin+'index.html'},ports:[{postMessage:value=>{reply=value;}}],waitUntil:promise=>{pending=promise;}});await pending;return reply;}
  return {handlers,stores,deleted,messages,attempts,required,cacheName,install,status,get skipped(){return skipped;}};
}

test('all mandatory bundles are local and the removed entries are absent',()=>{
  const w=worker();
  assert.equal(w.required.length,102);
  assert(w.required.includes('./public-site.css'));
  assert(w.required.includes('./public-site.js'));
  assert(w.required.includes('./refund.html'));
  assert.equal(new Set(w.required).size,w.required.length);
  assert(w.required.every(asset=>asset.startsWith('./')));
  assert(!w.required.includes('./'));
  assert(!w.required.includes('./release.json'));
  for(const asset of w.required)assert(fs.existsSync('public/'+asset.slice(2)),asset);
});

test('vendored browser bundles retain the audited pinned bytes and licence notices',()=>{
  const expected={
    'firebase/13.4.0/firebase-app-compat.js':'d7e73ad203850588e0c95a2b4c026fa49aac4a9b357ca53e1d26d7badc8af816',
    'firebase/13.4.0/firebase-auth-compat.js':'08820a53b534d1427cbf08455103e249954deca2ae8a751a44246db2ee020f4f',
    'firebase/13.4.0/firebase-firestore-compat.js':'7517b9cf5b1a7b91c2397cd1fbdb990d2da159b209e500bda65194036e6c0bc0',
    'firebase/13.4.0/firebase-storage-compat.js':'4e22c21474bd5ec57a0b8d5f75a72f64ade0a2e7b716f98997bab1ab456ba3e6',
    'firebase/13.4.0/firebase-functions-compat.js':'90bad510e9f3d886e9f404b5b341cef01c2cfe27ff61bac1be417196f0d3ba40',
    'jspdf/2.5.1/jspdf.umd.min.js':'98ccf17aa10c20bb1301762618fcc9b6ab3a4e7f26b6071d64d0b41154df3875',
    'html2canvas/1.4.1/html2canvas.min.js':'e87e550794322e574a1fda0c1549a3c70dae5a93d9113417a429016838eab8cb',
    'xlsx/0.18.5/xlsx.full.min.js':'c9506197caf809a075b6dee1da0d36fb19da7158ffe8a88e7b0c96c5d8623c99'
  };
  const w=worker();
  assert.equal(w.required.filter(asset=>asset.startsWith('./vendor/cdn/')).length,Object.keys(expected).length);
  for(const [relative,hash] of Object.entries(expected)){
    const file='vendor/cdn/'+relative;
    assert(w.required.includes('./'+file));
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),hash,file);
    assert.deepEqual(fs.readFileSync('public/'+file),fs.readFileSync(file));
  }
  for(const name of ['firebase-13.4.0-APACHE-2.0.txt','jsPDF-2.5.1-LICENSE.txt','html2canvas-1.4.1-LICENSE.txt','xlsx-0.18.5-LICENSE.txt'])assert(fs.existsSync('vendor/cdn/licenses/'+name));
});

test('a transient install fetch retries and completes without activating over the old worker',async()=>{
  const target=origin+'vendor/cdn/firebase/13.4.0/firebase-auth-compat.js';
  const w=worker((url,count)=>url===target&&count===1?Promise.reject(Error('temporary connection loss')):new Response('file'));
  await w.install();
  assert.equal(w.attempts.get(target),2);
  assert.equal(w.stores.get(w.cacheName).size,w.required.length);
  assert.equal(w.skipped,0);
  assert.equal(w.stores.get('schoolhub-cache-previous').size,1);
  const status=await w.status();
  assert.equal(status.cached,w.required.length);
  assert.equal(status.expected,w.required.length);
  w.stores.get(w.cacheName).delete(target);
  const incomplete=await w.status();
  assert.equal(incomplete.cached,w.required.length-1);
  assert.deepEqual([...incomplete.missing],['./vendor/cdn/firebase/13.4.0/firebase-auth-compat.js']);
});

test('a permanent missing bundle rejects and cleans only the incomplete new cache',async()=>{
  const target=origin+'vendor/cdn/firebase/13.4.0/firebase-auth-compat.js';
  const w=worker(url=>url===target?new Response('missing',{status:404}):new Response('file'));
  await assert.rejects(w.install(),/firebase-auth-compat\.js/);
  assert.equal(w.attempts.get(target),1);
  assert(!w.stores.has(w.cacheName));
  assert(w.stores.has('schoolhub-cache-previous'));
  assert.equal(w.skipped,0);
  assert.deepEqual(w.deleted,[w.cacheName]);
  assert.equal(w.messages[0].asset,'./vendor/cdn/firebase/13.4.0/firebase-auth-compat.js');
});

test('root navigation and a local bundle use the installed cache with no network',async()=>{
  let network=true;
  const w=worker(()=>network?new Response('file'):Promise.reject(Error('no internet')));
  await w.install();network=false;
  for(const url of [origin,origin+'vendor/cdn/xlsx/0.18.5/xlsx.full.min.js']){
    let response;
    w.handlers.fetch({request:{method:'GET',url,mode:url===origin?'navigate':'no-cors'},respondWith:promise=>{response=promise;}});
    assert.equal(await (await response).text(),'file');
  }
});

test('public admissions navigation stays outside the private app shell cache',async()=>{
  const w=worker();
  await w.install();
  let intercepted=false;
  w.handlers.fetch({request:{method:'GET',url:origin+'admissions.html?school='+'A'.repeat(32),mode:'navigate'},
    respondWith:()=>{intercepted=true;}});
  assert.equal(intercepted,false);
  assert(!w.required.includes('./admissions.html'));
  assert(w.required.includes('./admissions-settings.js'));
});
