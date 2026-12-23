(() => {
  'use strict';
  if (!window.firebase?.auth || !window.firebase?.functions) return;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const call = name => firebase.functions().httpsCallable(name);
  const bubble = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v13H8l-4 3V4Z"/><path d="M8 9h8M8 13h5"/></svg>';
  const sendIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 11 18-8-8 18-2-8-8-2Z"/><path d="m11 13 5-5"/></svg>';
  const attachIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m20 11.5-8.8 8.8a5 5 0 0 1-7.1-7.1l9.4-9.4a3.5 3.5 0 0 1 5 5l-9.4 9.4a2 2 0 0 1-2.8-2.8l8.7-8.7"/></svg>';
  const root = document.createElement('div');
  root.className = 'support-chat';
  root.innerHTML = `<button type="button" class="support-chat-launch" aria-label="Open SchoolHub Support chat" aria-expanded="false" title="Chat with SchoolHub Support">${bubble}</button><section class="support-chat-panel" role="dialog" aria-label="SchoolHub Support chat" hidden><header><div><strong>SchoolHub Support</strong><small>Chat with the developer</small></div><button type="button" class="support-chat-close" aria-label="Close Support chat">×</button></header><p class="support-chat-status" role="status"></p><ol class="support-chat-messages" aria-label="Support messages"></ol><form class="support-chat-compose"><label for="supportChatText">Message</label><div class="support-chat-input-wrap"><textarea id="supportChatText" maxlength="2000" rows="1" placeholder="Type a message…" required></textarea><div class="support-chat-attachment"><label class="support-chat-attach-label" for="supportChatScreenshot" title="Attach screenshot" aria-label="Attach screenshot">${attachIcon}</label><input id="supportChatScreenshot" type="file" accept="image/png,image/jpeg,image/webp" aria-label="Attach screenshot" aria-describedby="supportChatPrivacy"></div><button type="submit" aria-label="Send message" title="Send message">${sendIcon}</button></div><div class="support-chat-preview" hidden><img alt="Screenshot preview before sending"><button type="button" class="support-chat-remove">Remove screenshot</button></div><p class="support-chat-privacy" id="supportChatPrivacy">Before attaching, hide pupil names, IDs, passwords and other private details.</p></form></section>`;
  const launch = root.querySelector('.support-chat-launch'),panel = root.querySelector('.support-chat-panel');
  const parentPortal = document.body.classList.contains('parent-portal-page');
  if (parentPortal) root.hidden = true;
  const badge = document.createElement('span'); badge.className='support-chat-unread'; badge.hidden=true; badge.setAttribute('aria-hidden','true'); launch.appendChild(badge);
  const status = root.querySelector('.support-chat-status'),list = root.querySelector('.support-chat-messages');
  const input = root.querySelector('textarea'),form = root.querySelector('form');
  const attachment=form.querySelector('.support-chat-attachment');
  const fileInput=attachment.querySelector('input'),preview=form.querySelector('.support-chat-preview');
  function sizeInput(){input.style.height='auto';input.style.height=Math.min(input.scrollHeight,120)+'px';input.style.overflowY=input.scrollHeight>120?'auto':'hidden';schedulePanelLayout();}
  input.addEventListener('input',sizeInput);
  let layoutQueued=false;
  function schedulePanelLayout(){
    if(panel.hidden||layoutQueued)return;
    layoutQueued=true;
    (window.requestAnimationFrame||window.setTimeout)(()=>{layoutQueued=false;layoutPanel();},16);
  }
  function layoutPanel(){
    if(panel.hidden)return;
    const viewport=window.visualViewport;
    const available=Math.max(180,viewport?.height||window.innerHeight||document.documentElement.clientHeight);
    const keyboardOpen=Boolean(viewport&&viewport.height<(window.innerHeight||available)-120);
    const sheet=(window.matchMedia?.('(max-width:700px)').matches??window.innerWidth<=700)||keyboardOpen;
    panel.classList.toggle('support-chat-sheet',sheet);
    panel.classList.toggle('keyboard-open',keyboardOpen);
    if(!sheet){panel.style.top='';panel.style.height='';return;}
    const gap=keyboardOpen?8:12;
    const messages=[...list.children].reduce((sum,item)=>sum+item.getBoundingClientRect().height,0);
    const contentHeight=panel.querySelector('header').offsetHeight+status.offsetHeight+form.offsetHeight+messages+Math.max(0,list.children.length-1)*10+28;
    const cap=Math.max(160,available-gap*2);
    const height=Math.min(cap,Math.max(Math.min(300,cap),Math.min(available*.78,contentHeight)));
    panel.style.height=Math.round(height)+'px';
    panel.style.top=Math.round((viewport?.offsetTop||0)+available-height-gap)+'px';
  }
  window.visualViewport?.addEventListener('resize',schedulePanelLayout);
  window.visualViewport?.addEventListener('scroll',schedulePanelLayout);
  window.addEventListener('resize',schedulePanelLayout);
  window.addEventListener('orientationchange',schedulePanelLayout);
  sizeInput();
  let imageData='',imageSelection=0;
  form.querySelector('.support-chat-remove').onclick=()=>{imageSelection++;imageData='';fileInput.value='';preview.hidden=true;preview.querySelector('img').removeAttribute('src');schedulePanelLayout();};
  async function prepareScreenshot(file){
    if(!file||!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>12*1024*1024)throw Error('Choose a PNG, JPEG or WebP screenshot under 12 MB.');
    const source=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onerror=()=>reject(Error('Could not read screenshot.'));reader.onload=()=>{const img=new Image();img.onload=()=>resolve(img);img.onerror=()=>reject(Error('Could not open screenshot.'));img.src=reader.result;};reader.readAsDataURL(file);});
    const canvas=document.createElement('canvas');
    for(const [max,quality] of [[1800,.86],[1600,.8],[1400,.75],[1200,.7]]){
      const scale=Math.min(1,max/Math.max(source.width,source.height));canvas.width=Math.max(1,Math.round(source.width*scale));canvas.height=Math.max(1,Math.round(source.height*scale));
      const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(source,0,0,canvas.width,canvas.height);
      const url=canvas.toDataURL('image/jpeg',quality);
      if(url.length<1200000)return url;
    }
    throw Error('Screenshot is too large after resizing. Crop it and try again.');
  }
  fileInput.onchange=async()=>{const file=fileInput.files?.[0],selection=++imageSelection;if(!file)return;imageData='';preview.hidden=true;status.textContent='Preparing screenshot preview…';try{const url=await prepareScreenshot(file);if(selection!==imageSelection)return;imageData=url.split(',')[1];preview.querySelector('img').src=url;preview.hidden=false;status.textContent='Review the screenshot and hide private details before sending.';}catch(error){if(selection!==imageSelection)return;fileInput.value='';imageData='';preview.hidden=true;status.textContent=error.message||'Could not prepare screenshot.';}finally{schedulePanelLayout();}};
  const outbox = window.SchoolHubChatOutbox;
  let unsubscribe = null, unreadListener = null, poll = null, token = 0, cloudRows = [], recipientReadAtMs = 0, pendingDraft = null;
  function showUnread(count) { const n=Math.max(0,Number(count)||0);badge.hidden=!n;badge.textContent=n>99?'99+':String(n);launch.setAttribute('aria-label',n?`Open SchoolHub Support chat, ${n} unread message${n===1?'':'s'}`:'Open SchoolHub Support chat'); }
  function watchUnread(uid) { if(unreadListener)unreadListener();unreadListener=null;showUnread(0);recipientReadAtMs=0;if(!uid)return;unreadListener=firebase.firestore().collection('supportThreads').doc(uid).onSnapshot(snap=>{const row=snap.data()||{};showUnread(row.userUnread??(row.lastSenderUid&&row.lastSenderUid!==uid?1:0));recipientReadAtMs=Number(row.ownerReadAtMs||0);display(cloudRows);},()=>showUnread(0)); }
  function stop() { if (unsubscribe) unsubscribe(); if (poll) clearTimeout(poll); unsubscribe = null; poll = null; ++token; }
  function display(rows) {
    cloudRows=rows;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
    const uid = firebase.auth().currentUser?.uid;
    const saved=outbox?.list(uid,'support',uid)||[];
    list.innerHTML = (rows.length ? rows.map(row => `<li class="support-chat-message${row.senderUid===uid?' mine':''}"><strong>${escape(row.senderUid===uid?'You':row.senderName||'SchoolHub Support')}</strong><p>${escape(row.text)}</p>${row.hasScreenshot?`<button type="button" class="support-chat-view-image" data-screenshot-id="${escape(row.id)}">View screenshot</button>`:''}<time>${escape(row.createdAt?new Date(row.createdAt).toLocaleString():'Just now')}${row.senderUid===uid?` · ${row.createdAtMs&&recipientReadAtMs>=row.createdAtMs?'Read':'Confirmed in cloud'}`:''}</time></li>`).join('') : '<li class="support-chat-greeting">Hi! How can we help you?</li>') + saved.map(row=>`<li class="support-chat-message mine chat-outbox-item"><strong>You</strong><p>${escape(row.text)}</p>${row.payload?.imageData?'<small>Screenshot attached · </small>':''}<small>${row.state==='failed'?'Failed—retry':row.state==='sending'?'Sending…':'Saved on this device'}</small>${row.state==='failed'?`<button type="button" data-chat-retry="${escape(row.id)}">Retry</button>`:''}${row.state!=='sending'?`<button type="button" data-chat-discard="${escape(row.id)}">Discard</button>`:''}</li>`).join('');
    if (atBottom) list.scrollTop = list.scrollHeight;
    schedulePanelLayout();
  }
  list.addEventListener('click',async event=>{
    const button=event.target.closest('button');if(!button)return;
    const id=button.dataset.chatRetry;
    if(id){const row=outbox?.list(firebase.auth().currentUser?.uid,'support',firebase.auth().currentUser?.uid).find(item=>item.id===id);if(row)sendSaved(row);return;}
    const discardId=button.dataset.chatDiscard;
    if(discardId){outbox?.discard(discardId);if(pendingDraft?.row.id===discardId)pendingDraft=null;status.textContent='Unsent message discarded from this device.';return;}
    const messageId=button.dataset.screenshotId;if(!messageId)return;
    const item=button.closest('li'),shown=item.querySelector('img.support-chat-image');
    if(shown){shown.hidden=!shown.hidden;button.textContent=shown.hidden?'View screenshot':'Hide screenshot';return;}
    button.disabled=true;status.textContent='Loading private screenshot…';
    try{const result=await call('getSupportChatScreenshot')({messageId});const img=document.createElement('img');img.className='support-chat-image';img.alt='Attached Support screenshot';img.src=`data:image/jpeg;base64,${result.data?.imageData||''}`;item.insertBefore(img,button.nextSibling);button.textContent='Hide screenshot';status.textContent='Screenshot loaded from private storage.';}
    catch(error){status.textContent=error.message||'Could not open screenshot.';}finally{button.disabled=false;}
  });
  window.addEventListener('schoolhub-chat-outbox-change',()=>display(cloudRows));
  async function sendSaved(row){const result=await outbox.deliver(row,call('sendSupportChatMessage'),{});if(result.sending)return result;status.textContent=result.sent?'Message confirmed in cloud. Reading is not confirmed.':result.offline?'Saved on this device. Will retry when connected.':`Failed—retry. ${result.error?.message||'Check your connection.'}`;if(result.sent){if(pendingDraft?.row.id===row.id){if(input.value.trim()===pendingDraft.message&&imageData===pendingDraft.imageData){input.value='';sizeInput();form.querySelector('.support-chat-remove').click();}pendingDraft=null;}if(panel.hidden===false)load(true);}return result;}
  window.addEventListener('online',()=>{const uid=firebase.auth().currentUser?.uid;if(!uid)return;for(const row of outbox?.list(uid,'support',uid)||[])if(row.state==='saved')sendSaved(row);});
  function listen(uid,hasThread,current) {
    if (!hasThread) { poll = setTimeout(() => { if(current===token&&!panel.hidden) load(true); },20000); return; }
    unsubscribe = firebase.firestore().collection('supportThreads').doc(uid).collection('messages').orderBy('createdAt','desc').limit(100).onSnapshot({includeMetadataChanges:true}, snapshot => {
      if(current!==token||panel.hidden)return;
      display(snapshot.docs.reverse().map(doc => {const row=doc.data();return {...row,createdAt:row.createdAt?.toMillis?.()||0};}));
      status.textContent = snapshot.metadata.fromCache||snapshot.metadata.hasPendingWrites?'Showing cached or pending messages; cloud status not confirmed.':'Messages confirmed in cloud. Reading is shown per message.';
    },error => { status.textContent = error.message||'Could not refresh messages. Close and reopen chat.'; });
  }
  async function load(background=false) {
    stop(); const current=token;
    const user=firebase.auth().currentUser;
    if(!user){list.innerHTML='<li class="support-chat-empty">Sign in to chat with SchoolHub Support. For sign-in help, <a href="mailto:alatipha@ymail.com">email support</a>.</li>';form.hidden=true;status.textContent='';return;}
    form.hidden=false;if(!background)status.textContent='Opening Support chat…';
    try {
      const result=await call('getSupportChat')({});
      if(current!==token||panel.hidden)return;
      const data=result.data||{};
      recipientReadAtMs=Number(data.recipientReadAtMs||0);
      display(data.messages||[]);status.textContent='Messages confirmed in cloud. Reading is not confirmed.';
      listen(data.uid,data.hasThread,current);
    } catch(error) {if(current===token)status.textContent=error.message||'Could not open Support chat. Check your connection and try again.';}
  }
  function open() {panel.hidden=false;launch.setAttribute('aria-expanded','true');layoutPanel();load();input.focus();schedulePanelLayout();}
  function close(returnFocus = true) {stop();panel.hidden=true;launch.setAttribute('aria-expanded','false');panel.classList.remove('keyboard-open','support-chat-sheet');panel.style.top='';panel.style.height='';if(returnFocus)launch.focus();}
  if (parentPortal) window.SchoolHubParentSupport = allowed => {if(!allowed && !panel.hidden)close(false);root.hidden=!allowed;};
  launch.onclick=()=>panel.hidden?open():close();root.querySelector('.support-chat-close').onclick=close;
  form.onsubmit=async event=>{
    event.preventDefault();const message=input.value.trim();if(!message)return;
    if(fileInput.files?.length&&!imageData){status.textContent='Wait for the screenshot preview before sending.';return;}
    const button=form.querySelector('button');button.disabled=true;
    try {const sameDraft=pendingDraft&&pendingDraft.message===message&&pendingDraft.imageData===imageData;const row=sameDraft?pendingDraft.row:outbox.save(firebase.auth().currentUser?.uid,'support',firebase.auth().currentUser?.uid,message,imageData?{imageData}:{});pendingDraft={row,message,imageData};status.textContent='Saved on this device.';await sendSaved(row);}
    catch(error){status.textContent=error.message||'Could not save message on this device.';}
    finally{button.disabled=false;}
  };
  let chatUid = null;
  firebase.auth().onAuthStateChanged(user=>{
    const uid=user?.uid||null;
    if(uid!==chatUid){
      if(!panel.hidden)close(false);
      list.replaceChildren();status.textContent='';input.value='';pendingDraft=null;sizeInput();
      form.querySelector('.support-chat-remove').click();
      chatUid=uid;
    }
    stop();cloudRows=[];watchUnread(uid);
    if(!panel.hidden)load();
    if(user)for(const row of outbox?.list(uid,'support',uid)||[])if(row.state==='saved')sendSaved(row);
  });
  document.body.appendChild(root);
})();
