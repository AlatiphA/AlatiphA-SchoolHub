(() => {
  'use strict';
  const mount=document.getElementById('ownerMessagesMount');
  if(!mount||!window.firebase?.functions)return;
  const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const call=name=>firebase.functions().httpsCallable(name);
  const sendIcon='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 11 18-8-8 18-2-8-8-2Z"/><path d="m11 13 5-5"/></svg>';
  const quickReplies=[
    {id:'details',label:'Ask for details',text:'Thanks for contacting SchoolHub Support. Which page were you using, and what happened? You can attach a screenshot after hiding pupil names, IDs and passwords.'},
    {id:'sync',label:'Check sync status',text:'Please open Sync Center and tell me which item is pending or failed and what error it shows. Keep your saved device data until the item is confirmed in the cloud.'},
    {id:'update',label:'Check app version',text:'Please open Profile → About → Check for updates, then tell me the version shown and whether the problem continues after reopening SchoolHub.'}
  ];
  const launcher=document.createElement('button');
  launcher.type='button';
  launcher.className='owner-support-launcher';
  launcher.setAttribute('aria-label','Open developer Support chats');
  launcher.setAttribute('aria-expanded','false');
  launcher.title='Open SchoolHub Support chats';
  launcher.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v13H8l-4 3V4Z"/><path d="M8 9h8M8 13h5"/></svg>';
  const badge=document.createElement('span');badge.className='support-chat-unread';badge.hidden=true;badge.setAttribute('aria-hidden','true');launcher.appendChild(badge);
  launcher.hidden=true;
  const section=document.createElement('section');
  section.className='owner-support owner-support-floating';
  section.setAttribute('role','dialog');
  section.setAttribute('aria-label','SchoolHub Support chats');
  section.hidden=true;
  section.innerHTML='<header class="owner-support-header"><div><h2>SchoolHub Support</h2><p>Reply to SchoolHub users</p></div><button type="button" class="owner-support-close" data-support-close aria-label="Close Support chats">×</button></header><div class="owner-support-body"><div class="owner-support-toolbar"><strong>Conversations</strong><button type="button" class="owner-button" data-support-refresh>Refresh</button></div><div class="owner-support-filters"><label>Search school or user<input type="search" data-support-search placeholder="Name, email or school" autocomplete="off"></label><label>Sort<select data-support-sort><option value="unread">Unread first</option><option value="recent">Newest first</option></select></label></div><p class="owner-note" data-support-status role="status"></p><div class="owner-support-layout"><div class="owner-support-threads" data-support-threads></div><div class="owner-support-conversation" data-support-conversation><p class="owner-note">Choose a conversation to reply.</p></div></div></div>';
  document.body.append(launcher,section);
  const status=section.querySelector('[data-support-status]'),threads=section.querySelector('[data-support-threads]'),conversation=section.querySelector('[data-support-conversation]'),search=section.querySelector('[data-support-search]'),sort=section.querySelector('[data-support-sort]');
  let layoutQueued=false;
  function layoutSupport(){
    if(section.hidden)return;
    const viewport=window.visualViewport,available=Math.max(180,viewport?.height||window.innerHeight||document.documentElement.clientHeight);
    const keyboardOpen=Boolean(viewport&&viewport.height<(window.innerHeight||available)-120);
    const sheet=(window.matchMedia?.('(max-width:700px)').matches??window.innerWidth<=700)||keyboardOpen;
    section.classList.toggle('owner-support-sheet',sheet);
    if(!sheet){section.style.top='';section.style.height='';return;}
    const gap=keyboardOpen?8:12,cap=Math.max(160,available-gap*2);
    const height=Math.min(cap,Math.max(Math.min(260,cap),available*(keyboardOpen?.92:.78)));
    section.style.height=Math.round(height)+'px';
    section.style.top=Math.round((viewport?.offsetTop||0)+available-height-gap)+'px';
  }
  function scheduleSupportLayout(){
    if(section.hidden||layoutQueued)return;
    layoutQueued=true;
    (window.requestAnimationFrame||window.setTimeout)(()=>{layoutQueued=false;layoutSupport();},16);
  }
  window.visualViewport?.addEventListener('resize',scheduleSupportLayout);
  window.visualViewport?.addEventListener('scroll',scheduleSupportLayout);
  window.addEventListener('resize',scheduleSupportLayout);
  window.addEventListener('orientationchange',scheduleSupportLayout);
  const outbox=window.SchoolHubChatOutbox;
  let activeUid='',unsubscribe=null,threadUnsubscribe=null,sequence=0,cloudRows=[],threadRows=[],recipientReadAtMs=0,pendingReply=null;
  const stop=()=>{if(unsubscribe)unsubscribe();if(threadUnsubscribe)threadUnsubscribe();unsubscribe=null;threadUnsubscribe=null;};
  const available=()=>document.visibilityState==='visible'&&!launcher.hidden&&!document.getElementById('ownerDashboard').hidden;
  const visible=()=>available()&&!section.hidden;
  const showUnread=count=>{badge.hidden=!count;badge.textContent=count>99?'99+':String(count);launcher.setAttribute('aria-label',count?`Open developer Support chats, ${count} unread messages`:'Open developer Support chats');};
  function renderMessages(rows){cloudRows=rows;const list=conversation.querySelector('ol');if(!list)return;const atBottom=list.scrollHeight-list.scrollTop-list.clientHeight<90;const uid=firebase.auth().currentUser?.uid;const saved=outbox?.list(uid,'support',activeUid)||[];list.innerHTML=(rows.map(row=>`<li class="support-chat-message${row.senderUid===uid?' mine':''}"><strong>${escape(row.senderUid===uid?'You':row.senderName||'SchoolHub user')}</strong><p>${escape(row.text)}</p>${row.hasScreenshot?`<button type="button" class="support-chat-view-image" data-screenshot-id="${escape(row.id)}">View screenshot</button>`:''}<time>${escape(row.createdAt?new Date(row.createdAt).toLocaleString():'Just now')}${row.senderUid===uid?` · ${row.createdAtMs&&recipientReadAtMs>=row.createdAtMs?'Read':'Confirmed in cloud'}`:''}</time></li>`).join('')||'<li class="support-chat-empty">No messages yet.</li>')+saved.map(row=>`<li class="support-chat-message mine chat-outbox-item"><strong>You</strong><p>${escape(row.text)}</p><small>${row.state==='failed'?'Failed—retry':row.state==='sending'?'Sending…':'Saved on this device'}</small>${row.state==='failed'?`<button type="button" data-chat-retry="${escape(row.id)}">Retry</button>`:''}</li>`).join('');if(atBottom)list.scrollTop=list.scrollHeight;}
  async function sendSaved(row){const result=await outbox.deliver(row,call('sendSupportChatMessage'),{uid:row.thread});if(result.sending)return result;const state=conversation.querySelector('[data-thread-status]');if(state&&row.thread===activeUid)state.textContent=result.sent?'Reply confirmed in cloud. Reading is not confirmed.':result.offline?'Saved on this device. Will retry when connected.':`Failed—retry. ${result.error?.message||'Check your connection.'}`;if(result.sent){if(pendingReply?.row.id===row.id){if(pendingReply.input.isConnected&&pendingReply.input.value.trim()===pendingReply.text){pendingReply.input.value='';pendingReply.input.dispatchEvent(new Event('input'));}pendingReply=null;}loadThreads();}return result;}
  conversation.addEventListener('click',async event=>{const button=event.target.closest('button');if(!button)return;const id=button.dataset.chatRetry;if(id){const uid=firebase.auth().currentUser?.uid;const row=outbox?.list(uid,'support',activeUid).find(item=>item.id===id);if(row)sendSaved(row);return;}const messageId=button.dataset.screenshotId;if(!messageId)return;const item=button.closest('li'),shown=item.querySelector('img.support-chat-image');if(shown){shown.hidden=!shown.hidden;button.textContent=shown.hidden?'View screenshot':'Hide screenshot';return;}button.disabled=true;const state=conversation.querySelector('[data-thread-status]');if(state)state.textContent='Loading private screenshot…';try{const result=await call('getSupportChatScreenshot')({uid:activeUid,messageId});const img=document.createElement('img');img.className='support-chat-image';img.alt='Attached Support screenshot';img.src=`data:image/jpeg;base64,${result.data?.imageData||''}`;item.insertBefore(img,button.nextSibling);button.textContent='Hide screenshot';if(state)state.textContent='Screenshot loaded from private storage.';}catch(error){if(state)state.textContent=error.message||'Could not open screenshot.';}finally{button.disabled=false;}});
  window.addEventListener('schoolhub-chat-outbox-change',()=>renderMessages(cloudRows));
  window.addEventListener('online',()=>{const uid=firebase.auth().currentUser?.uid;if(!uid)return;for(const row of outbox?.list(uid,'support')||[])if(row.state==='saved')sendSaved(row);});
  async function openThread(uid,name,email){
    stop();activeUid=uid;const current=++sequence;
    section.classList.add('show-thread');
    scheduleSupportLayout();
    conversation.innerHTML=`<div class="owner-support-thread-head"><button type="button" class="owner-button" data-support-back aria-label="Back to conversations">←</button><div><h3>${escape(name)}</h3><p class="owner-note">${escape(email)}</p></div></div><p role="status" data-thread-status>Opening…</p><ol class="owner-support-messages" aria-label="Support messages"></ol><form class="owner-support-compose"><label for="ownerSupportQuickReply">Quick reply</label><select id="ownerSupportQuickReply"><option value="">Choose a common reply</option>${quickReplies.map(reply=>`<option value="${reply.id}">${escape(reply.label)}</option>`).join('')}</select><small>Inserts a draft you can edit before sending.</small><label for="ownerSupportReply">Reply</label><div class="owner-support-input-wrap"><textarea id="ownerSupportReply" maxlength="2000" rows="1" required placeholder="Type a message…"></textarea><button type="submit" class="owner-button owner-button-primary" aria-label="Send reply" title="Send reply">${sendIcon}</button></div></form>`;
    const replyInput=conversation.querySelector('textarea');
    const sizeReply=()=>{replyInput.style.height='auto';replyInput.style.height=Math.min(replyInput.scrollHeight,120)+'px';replyInput.style.overflowY=replyInput.scrollHeight>120?'auto':'hidden';};
    replyInput.addEventListener('input',sizeReply);sizeReply();
    conversation.querySelector('#ownerSupportQuickReply').onchange=event=>{const reply=quickReplies.find(item=>item.id===event.target.value);event.target.value='';if(!reply)return;const draft=replyInput.value.trim(),next=draft?`${draft}\n\n${reply.text}`:reply.text;if(next.length>2000){conversation.querySelector('[data-thread-status]').textContent='The reply would exceed 2,000 characters. Shorten the draft first.';return;}replyInput.value=next;sizeReply();replyInput.focus();};
    conversation.querySelector('[data-support-back]').onclick=()=>{section.classList.remove('show-thread');stop();};
    const threadStatus=conversation.querySelector('[data-thread-status]');
    try{
      const result=await call('getSupportChat')({uid});if(current!==sequence||!visible())return;
      recipientReadAtMs=Number(result.data?.recipientReadAtMs||0);
      renderMessages(result.data?.messages||[]);
      loadThreads();
      threadUnsubscribe=firebase.firestore().collection('supportThreads').doc(uid).onSnapshot(snap=>{if(current!==sequence||!visible())return;recipientReadAtMs=Number(snap.data()?.userReadAtMs||0);renderMessages(cloudRows);});
      unsubscribe=firebase.firestore().collection('supportThreads').doc(uid).collection('messages').orderBy('createdAt','desc').limit(100).onSnapshot({includeMetadataChanges:true},snap=>{if(current!==sequence||!visible())return;renderMessages(snap.docs.reverse().map(doc=>{const data=doc.data();return {...data,createdAt:data.createdAt?.toMillis?.()||0,createdAtMs:Number(data.createdAtMs||0)};}));threadStatus.textContent=snap.metadata.fromCache||snap.metadata.hasPendingWrites?'Showing cached or pending messages; cloud status not confirmed.':'Messages confirmed in cloud. Reading is shown per message.';},error=>{threadStatus.textContent=error.message||'Could not refresh messages.';});
    }catch(error){threadStatus.textContent=error.message||'Could not open conversation.';}
    conversation.querySelector('form').onsubmit=async event=>{event.preventDefault();const input=replyInput,button=conversation.querySelector('button[type="submit"]'),text=input.value.trim();if(!text)return;button.disabled=true;try{const sameReply=pendingReply&&pendingReply.thread===uid&&pendingReply.text===text;const row=sameReply?pendingReply.row:outbox.save(firebase.auth().currentUser?.uid,'support',uid,text,{uid});pendingReply={row,thread:uid,text,input};threadStatus.textContent='Saved on this device.';await sendSaved(row);}catch(error){threadStatus.textContent=error.message||'Could not save message on this device.';}finally{button.disabled=false;}};
  }
  function renderThreads(){
    if(!visible())return;
    const query=search.value.trim().toLocaleLowerCase();
    const rows=threadRows.filter(row=>!query||[row.name,row.email,row.schoolName,row.schoolId].some(value=>String(value||'').toLocaleLowerCase().includes(query))).sort((a,b)=>(sort.value==='unread'?(Number(b.unreadCount>0)-Number(a.unreadCount>0)):0)||(Number(b.updatedAt)||0)-(Number(a.updatedAt)||0));
    threads.innerHTML=rows.length?rows.map(row=>`<button type="button" class="owner-support-row${row.uid===activeUid?' active':''}" data-uid="${escape(row.uid)}"><strong>${escape(row.name)}</strong><small>${escape(row.email)} · ${escape(row.role)}</small>${row.schoolName?`<small>${escape(row.schoolName)}</small>`:''}${row.unreadCount?`<b class="chat-unread-label">${escape(row.unreadCount)} unread</b>`:''}<span>${escape(row.lastMessage)}</span></button>`).join(''):`<p class="owner-note">${threadRows.length?'No conversations match your search.':'No Support conversations yet.'}</p>`;
    status.textContent=`${rows.length} of ${threadRows.length} recent conversation${threadRows.length===1?'':'s'} shown${threadRows.length===100?' (latest 100)':''}. Opening a conversation clears its unread count.`;
  }
  threads.onclick=event=>{const button=event.target.closest('button[data-uid]');if(!button)return;const row=threadRows.find(item=>item.uid===button.dataset.uid);if(row)openThread(row.uid,row.name,row.email);};
  search.oninput=renderThreads;
  sort.onchange=renderThreads;
  async function loadThreads(){
    if(!available())return;if(visible())status.textContent='Loading Support conversations…';
    try{const result=await call('listSupportChats')({});if(!available())return;threadRows=result.data?.threads||[];showUnread(threadRows.reduce((sum,row)=>sum+(Number(row.unreadCount)||0),0));renderThreads();}catch(error){if(visible())status.textContent=error.message||'Could not load Support conversations.';}
  }
  section.querySelector('[data-support-refresh]').onclick=loadThreads;
  function open(){if(launcher.hidden)return;section.hidden=false;launcher.setAttribute('aria-expanded','true');layoutSupport();loadThreads();}
  function close(){stop();++sequence;section.hidden=true;section.classList.remove('show-thread','owner-support-sheet');section.style.top='';section.style.height='';launcher.setAttribute('aria-expanded','false');launcher.focus();}
  launcher.onclick=()=>section.hidden?open():close();
  section.querySelector('[data-support-close]').onclick=close;
  window.SchoolHubSupportInbox=open;
  window.SchoolHubSupportAccess=allowed=>{launcher.hidden=!allowed;if(!allowed){showUnread(0);stop();++sequence;section.hidden=true;section.classList.remove('show-thread');launcher.setAttribute('aria-expanded','false');}else loadThreads();};
  setInterval(()=>{if(available())loadThreads();else stop();},30000);
  firebase.auth().onAuthStateChanged(user=>{window.SchoolHubSupportAccess(!document.getElementById('ownerDashboard').hidden);activeUid='';conversation.innerHTML='<p class="owner-note">Choose a conversation to reply.</p>';threads.replaceChildren();if(user)for(const row of outbox?.list(user.uid,'support')||[])if(row.state==='saved')sendSaved(row);});
})();
