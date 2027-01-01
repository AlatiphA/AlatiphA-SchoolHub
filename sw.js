// AlatiphA SchoolHub service worker: cache static assets only.
const RELEASE_VERSION = '40.1.300';
const CACHE_NAME = 'schoolhub-cache-v40-private-images-1-release-' + RELEASE_VERSION;
// Install a complete cold-start shell before retiring the previous cache.
// Runtime-only library caching loses Firebase when an update activates after
// the current page already loaded those libraries through the old worker.
const VENDOR_SHELL = [
 './vendor/cdn/firebase/13.4.0/firebase-app-compat.js',
 './vendor/cdn/firebase/13.4.0/firebase-auth-compat.js',
 './vendor/cdn/firebase/13.4.0/firebase-firestore-compat.js',
 './vendor/cdn/firebase/13.4.0/firebase-storage-compat.js',
 './vendor/cdn/firebase/13.4.0/firebase-functions-compat.js',
 './vendor/cdn/jspdf/2.5.1/jspdf.umd.min.js',
 './vendor/cdn/html2canvas/1.4.1/html2canvas.min.js',
 './vendor/cdn/xlsx/0.18.5/xlsx.full.min.js'
];
const APP_SHELL = ['./complete-backup.js','./secret-visibility.js','./secret-visibility.css','./school-mail-settings.js','./automatic-workspace-sync.js','./live-calendar-sync.js','./service-access.js','./owner-access.js','./manual-billing.js','./owner-admin.js','./owner-admin.css','./owner-account-security.js','./push-messaging.js','./push-messaging.css','./messaging.html','./index.html','./parent.html','./parent-portal.js','./parent-portal.css','./school-chat.js','./school-chat.css','./faq.html','./faq-filter.js','./privacy.html','./terms.html','./refund.html','./complete-user-guide.html','./install.js','./style-3.css','./ui-polish.css','./communications.css','./communications.js','./app-4.js','./app-updates.js','./private-images.js','./offline-drafts.js','./staff-transfer.js','./staff-qualifications.js','./account-security.js','./fees.js','./fees-collector.js','./school-operations.js','./live-class-sync.js','./live-student-sync.js','./live-grade-sync.js','./live-attendance-sync.js','./record-edit-dialogs.js','./email-verification.js','./staff-add-draft.js','./lesson-observations.js','./weekly-supervision.js','./weekly-supervision.css','./school-operations.css','./sync-queue.js','./sync-client.js','./sync-review.js','./sync-worker.js','./firebase-config.js','./manifest.json','./icon.svg','./icon-192.png','./icon-512.png','./icon-512-maskable.png','./apple-touch-icon.png'];
APP_SHELL.unshift('./feature-libraries.js','./admissions-settings.js','./public-site.css','./public-site.js');
APP_SHELL.unshift('./support-chat.js','./support-chat.css','./owner-support.js');
APP_SHELL.unshift('./chat-outbox.js');
APP_SHELL.unshift('./report-pdf-preview.js','./vendor/pdfjs/pdf.min.mjs','./vendor/pdfjs/pdf.worker.min.mjs');
APP_SHELL.unshift('./report-theme-preview.js');
APP_SHELL.unshift('./preview-no-image.jpg');
APP_SHELL.unshift('./navigation-drawer.js','./absence-followup.js','./attendance-corrections.js');
APP_SHELL.unshift(...['FoxitDingbats.pfb','FoxitFixed.pfb','FoxitFixedBold.pfb','FoxitFixedBoldItalic.pfb','FoxitFixedItalic.pfb','FoxitSerif.pfb','FoxitSerifBold.pfb','FoxitSerifBoldItalic.pfb','FoxitSerifItalic.pfb','FoxitSymbol.pfb','LiberationSans-Bold.ttf','LiberationSans-BoldItalic.ttf','LiberationSans-Italic.ttf','LiberationSans-Regular.ttf'].map(file => './vendor/pdfjs/standard_fonts/' + file));
const REQUIRED_SHELL = [...APP_SHELL,...VENDOR_SHELL];
const CORE_FILES = /\/(?:app-4|staff-transfer|firebase-config|install)\.js$|\/(?:style-3|ui-polish)\.css$|\/index\.html$/;
const BACKGROUND_SYNC_TAG = 'schoolhub-pending-sync-v1';
if (typeof importScripts === 'function') importScripts('./sync-queue.js','./sync-worker.js');
const NOTIFICATION_TAP_CACHE = 'schoolhub-notification-taps-v1';
function notificationTapKey(){return new URL('./__notification_tap__', self.location.href).href;}
async function readNotificationTap() {
  const cache=await caches.open(NOTIFICATION_TAP_CACHE),response=await cache.match(notificationTapKey());
  if(!response)return null;
  const tap=await response.json();
  if(Date.now()-tap.at>5*60*1000){await cache.delete(notificationTapKey());return null;}
  return tap;
}
async function retainNotificationTap(notification) {
  const tap={uid:notification.data?.recipientUid || '',tapId:`${Date.now()}-${Math.random().toString(36).slice(2)}`,at:Date.now()};
  const cache=await caches.open(NOTIFICATION_TAP_CACHE);
  await cache.put(notificationTapKey(),new Response(JSON.stringify(tap),{headers:{'Content-Type':'application/json'}}));
  return tap;
}
self.addEventListener('message',event=>{
  if(!['GET_WORKER_VERSION','GET_SHELL_STATUS','CHECK_NOTIFICATION_TAP','ACK_NOTIFICATION_TAP'].includes(event.data?.type))return;
  const source=event.source;
  try{const url=new URL(source?.url),scope=new URL('./',self.location.href);if(url.origin!==scope.origin||!url.pathname.startsWith(scope.pathname))return;}catch(_){return;}
  if(event.data.type==='GET_WORKER_VERSION'){const reply={type:'SCHOOLHUB_WORKER_VERSION',cacheName:CACHE_NAME,version:RELEASE_VERSION};if(event.ports?.[0])event.ports[0].postMessage(reply);else source.postMessage(reply);return;}
  if(event.data.type==='GET_SHELL_STATUS'){
    event.waitUntil((async()=>{
      let reply;
      try{
        const cache=await caches.open(CACHE_NAME),saved=new Set((await cache.keys()).map(request=>request.url));
        const missing=REQUIRED_SHELL.filter(asset=>!saved.has(new URL(asset,self.location.href).href));
        reply={type:'SCHOOLHUB_SHELL_STATUS',version:RELEASE_VERSION,expected:REQUIRED_SHELL.length,cached:REQUIRED_SHELL.length-missing.length,missing:missing.slice(0,3)};
      }catch(_){reply={type:'SCHOOLHUB_SHELL_STATUS',version:RELEASE_VERSION,expected:REQUIRED_SHELL.length,cached:0,unavailable:true};}
      if(event.ports?.[0])event.ports[0].postMessage(reply);else source.postMessage(reply);
    })());
    return;
  }
  event.waitUntil((async()=>{
    const tap=await readNotificationTap();
    if(event.data.type==='CHECK_NOTIFICATION_TAP' && event.ports?.[0]){event.ports[0].postMessage({type:'SCHOOLHUB_NOTIFICATION_TAP',tap:tap && (!tap.uid || tap.uid===event.data.uid) ? tap : null});return;}
    if(!tap)return;
    if(event.data.type==='ACK_NOTIFICATION_TAP'){
      if(tap.tapId===event.data.tapId){const cache=await caches.open(NOTIFICATION_TAP_CACHE);await cache.delete(notificationTapKey());}return;
    }
    if(!event.data.uid)return;
    if(tap.uid&&tap.uid!==event.data.uid)return;
    source.postMessage({type:'OPEN_NOTIFICATIONS',...tap});
  })());
});
const backgroundSyncWaiters = new Map();
self.addEventListener('message',e=>{
  if(e.data?.type==='SCHOOLHUB_PUSH_BIND')storeSchoolHubPushBinding(e);
  if(e.data?.type==='SKIP_WAITING')self.skipWaiting();
  if(e.data?.type==='SCHOOLHUB_BACKGROUND_SYNC_RESULT'&&e.data.syncId){
    const waiter=backgroundSyncWaiters.get(e.data.syncId);if(waiter&&(!waiter.clientId||!e.source?.id||e.source.id===waiter.clientId)){backgroundSyncWaiters.delete(e.data.syncId);e.data.ok?waiter.resolve():waiter.reject(new Error('Client sync did not complete'));}
  }
});
async function dispatchBackgroundSyncToClient(){
  const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
  if(!windows.length)throw new Error('No active SchoolHub client is available yet.');
  const syncId=`${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const completion=new Promise((resolve,reject)=>{const timer=setTimeout(()=>{backgroundSyncWaiters.delete(syncId);reject(new Error('Background sync acknowledgement timed out'));},25000);backgroundSyncWaiters.set(syncId,{clientId:windows[0].id,resolve:()=>{clearTimeout(timer);resolve();},reject:error=>{clearTimeout(timer);reject(error);}});});
  // One client owns the acknowledgement; other tabs cannot reject a successful save.
  windows[0].postMessage({type:'SCHOOLHUB_BACKGROUND_SYNC',syncId});
  return completion;
}
self.addEventListener('sync',event=>{if(event.tag===BACKGROUND_SYNC_TAG)event.waitUntil((async()=>{
  if (self.SchoolHubSyncWorker) {
    const completed = await self.SchoolHubSyncWorker.run();
    if (completed) return;
  }
  await dispatchBackgroundSyncToClient();
})());});self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    if(event.notification.data?.push===true && event.notification.data?.recipientUid!==await readSchoolHubPushBinding())return;
    const tap=await retainNotificationTap(event.notification);
    const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    const scope=new URL('./',self.location.href);
    const appWindows=windows.filter(client=>{try{const url=new URL(client.url);return url.origin===scope.origin&&url.pathname.startsWith(scope.pathname);}catch(_){return false;}});
    if(appWindows.length){
      const client=appWindows.find(client=>client.visibilityState==='visible')||appWindows[0];
      if(typeof client.focus==='function')await client.focus();
      client.postMessage({type:'OPEN_NOTIFICATIONS',...tap});
      return;
    }
    if(self.clients.openWindow)await self.clients.openWindow(tap.uid ? `./?notifications=1&notificationUid=${encodeURIComponent(tap.uid)}&notificationTap=${encodeURIComponent(tap.tapId)}` : './?notifications=1');
  })());
});
async function fetchInstallAsset(url){
  const timeout=url.includes('/vendor/pdfjs/')?45000:6000;
  let failure;
  for(let attempt=0;attempt<2;attempt++){
    try{
      const request=new Request(new URL(url,self.location.href),{cache:'reload'});
      const response=await fetchWithTimeout(request,timeout);
      if(response.ok)return response;
      failure=new Error('HTTP '+response.status);
      if(response.status>=400&&response.status<500&&response.status!==408&&response.status!==429)break;
    }catch(error){failure=error;}
    if(attempt===0)await new Promise(resolve=>setTimeout(resolve,300));
  }
  throw failure||new Error('Download failed');
}
async function reportInstallFailure(asset){
  try{
    const scope=new URL('./',self.location.href),windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    for(const client of windows){
      const url=new URL(client.url);
      if(url.origin===scope.origin&&url.pathname.startsWith(scope.pathname))client.postMessage({type:'SCHOOLHUB_SHELL_INSTALL_FAILED',version:RELEASE_VERSION,asset});
    }
  }catch(_){}
}
self.addEventListener('install',e=>{e.waitUntil((async()=>{
  try{
    const cache=await caches.open(CACHE_NAME);
    // Every existing offline feature remains mandatory. A failed batch cannot
    // activate an incomplete worker or remove the previous working cache.
    for(let i=0;i<REQUIRED_SHELL.length;i+=8){
      const batch=REQUIRED_SHELL.slice(i,i+8);
      const results=await Promise.all(batch.map(async url=>{
        try{await cache.put(url,await fetchInstallAsset(url));return null;}
        catch(error){return {url,error};}
      }));
      const failed=results.find(Boolean);
      if(failed){const error=new Error('Incomplete app shell: '+failed.url+' ('+failed.error.message+')');error.asset=failed.url;throw error;}
    }
    if(!self.registration?.active)await self.skipWaiting();
  }catch(error){
    // The release workflow gives each worker a unique cache name. Clean only
    // this incomplete new cache; the active worker's cache remains untouched.
    await caches.delete(CACHE_NAME).catch(()=>{});
    await reportInstallFailure(error.asset||'unknown asset');
    throw error;
  }
})());});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k.startsWith('schoolhub-cache-')&&k!==CACHE_NAME).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
async function fetchWithTimeout(request, timeoutMs=6000){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
 try{return await fetch(request,{cache:'no-store',signal:controller.signal});}
 finally{clearTimeout(timer);}
}
async function cacheFirst(request){
 const cache=await caches.open(CACHE_NAME),cached=await cache.match(request,{ignoreSearch:true});
 // The installed shell is the startup source of truth. Do not wait for a
 // background network check before serving a page, script, style or library.
 if(cached)return cached;
 const response=await fetchWithTimeout(request);
 if(response.ok)await cache.put(request,response.clone());
 return response;
}
async function cacheFirstNavigation(request){
 const cache=await caches.open(CACHE_NAME),cached=await cache.match(request,{ignoreSearch:true});
 if(cached)return cached;
 const url=new URL(request.url),root=new URL('./',self.location.href);
 if(url.origin===root.origin&&url.pathname===root.pathname){
  const index=await cache.match('./index.html',{ignoreSearch:true});
  if(index)return index;
 }
 try{
  const response=await fetchWithTimeout(request,8000);
  if(response.ok)await cache.put(request,response.clone());
  return response;
 }catch(error){
  const fallback=await cache.match('./index.html',{ignoreSearch:true});
  if(fallback)return fallback;
  throw error;
 }
}
self.addEventListener('fetch',event=>{const request=event.request;if(request.method!=='GET')return;const url=new URL(request.url);const sameOrigin=url.origin===self.location.origin;
  if(sameOrigin&&url.pathname===new URL('./admissions.html',self.location.href).pathname)return;
  if(sameOrigin&&url.pathname===new URL('./release.json',self.location.href).pathname)return;
  const shell=sameOrigin&&(request.mode==='navigate'||REQUIRED_SHELL.some(p=>new URL(p,self.location.href).pathname===url.pathname));
  const library=(url.hostname==='www.gstatic.com'&&url.pathname.startsWith('/firebasejs/'))||(url.hostname==='cdnjs.cloudflare.com'&&url.pathname.startsWith('/ajax/libs/'));
  if(!shell&&!library)return;
  event.respondWith(shell&&request.mode==='navigate'?cacheFirstNavigation(request):cacheFirst(request));
});

// Device opt-in is bound to one signed-in account, independent of shell updates.
const PUSH_BIND_CACHE='schoolhub-push-binding-v1';
async function readSchoolHubPushBinding(){try{const c=await caches.open(PUSH_BIND_CACHE),r=await c.match(new URL('./__push_binding__',self.location.href).href);return r?(await r.json()).uid||'':'';}catch(_){return '';}}
function storeSchoolHubPushBinding(event){
 event.waitUntil((async()=>{let ok=false;try{const root=new URL('./',self.location.href),source=new URL(event.source.url),uid=event.data.uid;if(source.origin!==root.origin||!source.pathname.startsWith(root.pathname)||typeof uid!=='string'||uid.length>128)throw Error('Invalid binding');const c=await caches.open(PUSH_BIND_CACHE);await c.put(new URL('./__push_binding__',root).href,new Response(JSON.stringify({uid}),{headers:{'Content-Type':'application/json'}}));ok=true;}catch(_){}event.ports?.[0]?.postMessage({ok});})());
}

self.addEventListener('push',event=>event.waitUntil((async()=>{
 let p;try{p=event.data?.json()?.data;}catch(_){return;}
 if(p?.schoolHub!=='1'||typeof p.uid!=='string'||p.uid!==await readSchoolHubPushBinding()||typeof p.noticeId!=='string'||!/^[A-Za-z0-9_-]{1,200}$/.test(p.noticeId))return;
 const clients=await self.clients.matchAll({type:'window',includeUncontrolled:true});
 if(clients.some(c=>c.visibilityState==='visible'&&new URL(c.url).origin===new URL(self.location.href).origin))return;
 const root=new URL('./',self.location.href);
 await self.registration.showNotification('SchoolHub notification',{body:'Open SchoolHub to read your notification.',icon:new URL('icon-192.png',root).href,badge:new URL('icon-192.png',root).href,tag:'schoolhub-'+p.noticeId,renotify:false,data:{recipientUid:p.uid,notificationId:p.noticeId,push:true,url:'./?notifications=1'}});
})()));
