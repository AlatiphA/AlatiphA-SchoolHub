(() => {
  'use strict';
  const mount=document.getElementById('ownerMessagesMount');
  if(!mount||!window.firebase?.functions)return;
  const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const call=name=>firebase.functions().httpsCallable(name);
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
  section.innerHTML='<header class="owner-support-header"><div><h2>SchoolHub Support</h2><p>Reply to SchoolHub users</p></div><button type="button" class="owner-support-close" data-support-close aria-label="Close Support chats">×</button></header><div class="owner-support-body"><div class="owner-support-toolbar"><strong>Conversations</strong><button type="button" class="owner-button" data-support-refresh>Refresh</button></div><p class="owner-note" data-support-status role="status"></p><div class="owner-support-layout"><div class="owner-support-threads" data-support-threads></div><div class="owner-support-conversation" data-support-conversation><p class="owner-note">Choose a conversation to reply.</p></div></div></div>';
  document.body.append(launcher,section);
  const status=section.querySelector('[data-support-status]'),threads=section.querySelector('[data-support-threads]'),conversation=section.querySelector('[data-support-conversation]');
  let activeUid='',unsubscribe=null,sequence=0;
  const stop=()=>{if(unsubscribe)unsubscribe();unsubscribe=null;};
  const available=()=>document.visibilityState==='visible'&&!launcher.hidden&&!document.getElementById('ownerDashboard').hidden;
  const visible=()=>available()&&!section.hidden;
  const showUnread=count=>{badge.hidden=!count;badge.textContent=count>99?'99+':String(count);launcher.setAttribute('aria-label',count?`Open developer Support chats, ${count} unread messages`:'Open developer Support chats');};
  function renderMessages(rows){const list=conversation.querySelector('ol');if(!list)return;const atBottom=list.scrollHeight-list.scrollTop-list.clientHeight<90;const uid=firebase.auth().currentUser?.uid;list.innerHTML=rows.map(row=>`<li class="support-chat-message${row.senderUid===uid?' mine':''}"><strong>${escape(row.senderUid===uid?'You':row.senderName||'SchoolHub user')}</strong><p>${escape(row.text)}</p><time>${escape(row.createdAt?new Date(row.createdAt).toLocaleString():'Just now')}</time></li>`).join('')||'<li class="support-chat-empty">No messages yet.</li>';if(atBottom)list.scrollTop=list.scrollHeight;}
  async function openThread(uid,name,email){
    stop();activeUid=uid;const current=++sequence;
    section.classList.add('show-thread');
    conversation.innerHTML=`<div class="owner-support-thread-head"><button type="button" class="owner-button" data-support-back aria-label="Back to conversations">←</button><div><h3>${escape(name)}</h3><p class="owner-note">${escape(email)}</p></div></div><p role="status" data-thread-status>Opening…</p><ol class="owner-support-messages" aria-label="Support messages"></ol><form class="owner-support-compose"><label for="ownerSupportReply">Reply</label><textarea id="ownerSupportReply" maxlength="2000" rows="3" required placeholder="Type a message…"></textarea><button type="submit" class="owner-button owner-button-primary">Send reply</button></form>`;
    conversation.querySelector('[data-support-back]').onclick=()=>{section.classList.remove('show-thread');stop();};
    const threadStatus=conversation.querySelector('[data-thread-status]');
    try{
      const result=await call('getSupportChat')({uid});if(current!==sequence||!visible())return;
      renderMessages(result.data?.messages||[]);
      loadThreads();
      unsubscribe=firebase.firestore().collection('supportThreads').doc(uid).collection('messages').orderBy('createdAt','desc').limit(100).onSnapshot({includeMetadataChanges:true},snap=>{if(current!==sequence||!visible())return;renderMessages(snap.docs.reverse().map(doc=>{const data=doc.data();return {...data,createdAt:data.createdAt?.toMillis?.()||0};}));threadStatus.textContent=snap.metadata.fromCache?'Showing cached messages; cloud status not confirmed.':'Messages confirmed in cloud. Reading is not confirmed.';},error=>{threadStatus.textContent=error.message||'Could not refresh messages.';});
    }catch(error){threadStatus.textContent=error.message||'Could not open conversation.';}
    conversation.querySelector('form').onsubmit=async event=>{event.preventDefault();const input=conversation.querySelector('textarea'),button=conversation.querySelector('button'),text=input.value.trim();if(!text)return;button.disabled=true;threadStatus.textContent='Sending… not yet saved.';try{await call('sendSupportChatMessage')({uid,text});input.value='';threadStatus.textContent='Reply confirmed in cloud. Reading is not confirmed.';loadThreads();}catch(error){threadStatus.textContent=`Not sent; text retained for retry. ${error.message||'Check your connection.'}`;}finally{button.disabled=false;}};
  }
  async function loadThreads(){
    if(!available())return;if(visible())status.textContent='Loading Support conversations…';
    try{const result=await call('listSupportChats')({});if(!available())return;const rows=result.data?.threads||[];showUnread(rows.reduce((sum,row)=>sum+(Number(row.unreadCount)||0),0));if(!visible())return;threads.innerHTML=rows.length?rows.map(row=>`<button type="button" class="owner-support-row${row.uid===activeUid?' active':''}" data-uid="${escape(row.uid)}"><strong>${escape(row.name)}</strong><small>${escape(row.email)} · ${escape(row.role)}</small>${row.unreadCount?`<b class="chat-unread-label">${escape(row.unreadCount)} unread</b>`:''}<span>${escape(row.lastMessage)}</span></button>`).join(''):'<p class="owner-note">No Support conversations yet.</p>';threads.querySelectorAll('button').forEach((button,index)=>button.onclick=()=>openThread(rows[index].uid,rows[index].name,rows[index].email));status.textContent=`${rows.length} conversation${rows.length===1?'':'s'} shown. Unread counts clear when a conversation is opened.`;}catch(error){if(visible())status.textContent=error.message||'Could not load Support conversations.';}
  }
  section.querySelector('[data-support-refresh]').onclick=loadThreads;
  function open(){if(launcher.hidden)return;section.hidden=false;launcher.setAttribute('aria-expanded','true');loadThreads();}
  function close(){stop();++sequence;section.hidden=true;section.classList.remove('show-thread');launcher.setAttribute('aria-expanded','false');launcher.focus();}
  launcher.onclick=()=>section.hidden?open():close();
  section.querySelector('[data-support-close]').onclick=close;
  window.SchoolHubSupportInbox=open;
  window.SchoolHubSupportAccess=allowed=>{launcher.hidden=!allowed;if(!allowed){showUnread(0);stop();++sequence;section.hidden=true;section.classList.remove('show-thread');launcher.setAttribute('aria-expanded','false');}else loadThreads();};
  setInterval(()=>{if(available())loadThreads();else stop();},30000);
  firebase.auth().onAuthStateChanged(()=>{window.SchoolHubSupportAccess(!document.getElementById('ownerDashboard').hidden);activeUid='';conversation.innerHTML='<p class="owner-note">Choose a conversation to reply.</p>';threads.replaceChildren();});
})();
