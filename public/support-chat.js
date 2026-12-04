(() => {
  'use strict';
  if (!window.firebase?.auth || !window.firebase?.functions) return;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const call = name => firebase.functions().httpsCallable(name);
  const bubble = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v13H8l-4 3V4Z"/><path d="M8 9h8M8 13h5"/></svg>';
  const sendIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 11 18-8-8 18-2-8-8-2Z"/><path d="m11 13 5-5"/></svg>';
  const root = document.createElement('div');
  root.className = 'support-chat';
  root.innerHTML = `<button type="button" class="support-chat-launch" aria-label="Open SchoolHub Support chat" aria-expanded="false" title="Chat with SchoolHub Support">${bubble}</button><section class="support-chat-panel" role="dialog" aria-label="SchoolHub Support chat" hidden><header><div><strong>SchoolHub Support</strong><small>Chat with the developer</small></div><button type="button" class="support-chat-close" aria-label="Close Support chat">×</button></header><p class="support-chat-status" role="status"></p><ol class="support-chat-messages" aria-label="Support messages"></ol><form class="support-chat-compose"><label for="supportChatText">Message</label><textarea id="supportChatText" maxlength="2000" rows="2" placeholder="Type a message…" required></textarea><button type="submit" aria-label="Send message" title="Send message">${sendIcon}<span>Send</span></button></form></section>`;
  const launch = root.querySelector('.support-chat-launch'),panel = root.querySelector('.support-chat-panel');
  const badge = document.createElement('span'); badge.className='support-chat-unread'; badge.hidden=true; badge.setAttribute('aria-hidden','true'); launch.appendChild(badge);
  const status = root.querySelector('.support-chat-status'),list = root.querySelector('.support-chat-messages');
  const input = root.querySelector('textarea'),form = root.querySelector('form');
  const outbox = window.SchoolHubChatOutbox;
  let unsubscribe = null, unreadListener = null, poll = null, token = 0, cloudRows = [], recipientReadAtMs = 0;
  function showUnread(count) { const n=Math.max(0,Number(count)||0);badge.hidden=!n;badge.textContent=n>99?'99+':String(n);launch.setAttribute('aria-label',n?`Open SchoolHub Support chat, ${n} unread message${n===1?'':'s'}`:'Open SchoolHub Support chat'); }
  function watchUnread(uid) { if(unreadListener)unreadListener();unreadListener=null;showUnread(0);recipientReadAtMs=0;if(!uid)return;unreadListener=firebase.firestore().collection('supportThreads').doc(uid).onSnapshot(snap=>{const row=snap.data()||{};showUnread(row.userUnread??(row.lastSenderUid&&row.lastSenderUid!==uid?1:0));recipientReadAtMs=Number(row.ownerReadAtMs||0);display(cloudRows);},()=>showUnread(0)); }
  function stop() { if (unsubscribe) unsubscribe(); if (poll) clearTimeout(poll); unsubscribe = null; poll = null; ++token; }
  function display(rows) {
    cloudRows=rows;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
    const uid = firebase.auth().currentUser?.uid;
    const saved=outbox?.list(uid,'support',uid)||[];
    list.innerHTML = (rows.length ? rows.map(row => `<li class="support-chat-message${row.senderUid===uid?' mine':''}"><strong>${escape(row.senderUid===uid?'You':row.senderName||'SchoolHub Support')}</strong><p>${escape(row.text)}</p><time>${escape(row.createdAt?new Date(row.createdAt).toLocaleString():'Just now')}${row.senderUid===uid?` · ${row.createdAtMs&&recipientReadAtMs>=row.createdAtMs?'Read':'Confirmed in cloud'}`:''}</time></li>`).join('') : '<li class="support-chat-greeting">Hi! How can we help you?</li>') + saved.map(row=>`<li class="support-chat-message mine chat-outbox-item"><strong>You</strong><p>${escape(row.text)}</p><small>${row.state==='failed'?'Failed—retry':row.state==='sending'?'Sending…':'Saved on this device'}</small>${row.state==='failed'?`<button type="button" data-chat-retry="${escape(row.id)}">Retry</button>`:''}</li>`).join('');
    if (atBottom) list.scrollTop = list.scrollHeight;
  }
  list.addEventListener('click',event=>{const id=event.target.closest('[data-chat-retry]')?.dataset.chatRetry;const row=outbox?.list(firebase.auth().currentUser?.uid,'support',firebase.auth().currentUser?.uid).find(item=>item.id===id);if(row)sendSaved(row);});
  window.addEventListener('schoolhub-chat-outbox-change',()=>display(cloudRows));
  async function sendSaved(row){const result=await outbox.deliver(row,call('sendSupportChatMessage'),{});if(result.sending)return;status.textContent=result.sent?'Message confirmed in cloud. Reading is not confirmed.':result.offline?'Saved on this device. Will retry when connected.':`Failed—retry. ${result.error?.message||'Check your connection.'}`;if(result.sent&&panel.hidden===false)load(true);}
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
  function open() {panel.hidden=false;launch.setAttribute('aria-expanded','true');load();input.focus();}
  function close() {stop();panel.hidden=true;launch.setAttribute('aria-expanded','false');launch.focus();}
  launch.onclick=()=>panel.hidden?open():close();root.querySelector('.support-chat-close').onclick=close;
  form.onsubmit=async event=>{
    event.preventDefault();const message=input.value.trim();if(!message)return;
    const button=form.querySelector('button');button.disabled=true;
    try {const row=outbox.save(firebase.auth().currentUser?.uid,'support',firebase.auth().currentUser?.uid,message);input.value='';status.textContent='Saved on this device.';await sendSaved(row);}
    catch(error){status.textContent=error.message||'Could not save message on this device.';}
    finally{button.disabled=false;}
  };
  firebase.auth().onAuthStateChanged(user=>{stop();cloudRows=[];watchUnread(user?.uid);if(!panel.hidden)load();if(user)for(const row of outbox?.list(user.uid,'support',user.uid)||[])if(row.state==='saved')sendSaved(row);});
  document.body.appendChild(root);
})();
