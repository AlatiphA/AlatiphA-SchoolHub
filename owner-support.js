(() => {
  'use strict';
  const mount=document.getElementById('ownerMessagesMount');
  if(!mount||!window.firebase?.functions)return;
  const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const call=name=>firebase.functions().httpsCallable(name);
  const section=document.createElement('section');
  section.className='owner-support';
  section.innerHTML='<div class="owner-section-head"><div><h2>SchoolHub Support inbox</h2><p>Questions sent through the floating Support chat.</p></div><button type="button" class="owner-button" data-support-refresh>Refresh</button></div><p class="owner-note" data-support-status role="status"></p><div class="owner-support-layout"><div data-support-threads></div><div data-support-conversation><p class="owner-note">Choose a conversation to reply.</p></div></div>';
  mount.before(section);
  const status=section.querySelector('[data-support-status]'),threads=section.querySelector('[data-support-threads]'),conversation=section.querySelector('[data-support-conversation]');
  let activeUid='',unsubscribe=null,refreshTimer=null,sequence=0;
  const stop=()=>{if(unsubscribe)unsubscribe();unsubscribe=null;};
  const visible=()=>document.visibilityState==='visible'&&!document.getElementById('ownerPanel-messages').hidden&&!document.getElementById('ownerDashboard').hidden;
  function renderMessages(rows){const list=conversation.querySelector('ol');if(!list)return;const atBottom=list.scrollHeight-list.scrollTop-list.clientHeight<90;const uid=firebase.auth().currentUser?.uid;list.innerHTML=rows.map(row=>`<li class="support-chat-message${row.senderUid===uid?' mine':''}"><strong>${escape(row.senderUid===uid?'You':row.senderName||'SchoolHub user')}</strong><p>${escape(row.text)}</p><time>${escape(row.createdAt?new Date(row.createdAt).toLocaleString():'Just now')}</time></li>`).join('')||'<li class="support-chat-empty">No messages yet.</li>';if(atBottom)list.scrollTop=list.scrollHeight;}
  async function openThread(uid,name,email){
    stop();activeUid=uid;const current=++sequence;
    conversation.innerHTML=`<h3>${escape(name)}</h3><p class="owner-note">${escape(email)}</p><p role="status" data-thread-status>Opening…</p><ol class="owner-support-messages" aria-label="Support messages"></ol><form class="owner-support-compose"><label for="ownerSupportReply">Reply</label><textarea id="ownerSupportReply" maxlength="2000" rows="3" required placeholder="Write a reply…"></textarea><button type="submit" class="owner-button owner-button-primary">Send reply</button></form>`;
    const threadStatus=conversation.querySelector('[data-thread-status]');
    try{
      const result=await call('getSupportChat')({uid});if(current!==sequence||!visible())return;
      renderMessages(result.data?.messages||[]);
      unsubscribe=firebase.firestore().collection('supportThreads').doc(uid).collection('messages').orderBy('createdAt','desc').limit(100).onSnapshot(snap=>{if(current!==sequence||!visible())return;renderMessages(snap.docs.reverse().map(doc=>{const data=doc.data();return {...data,createdAt:data.createdAt?.toMillis?.()||0};}));threadStatus.textContent=snap.metadata.fromCache?'Showing saved messages. Reconnecting…':'Live updates connected.';},error=>{threadStatus.textContent=error.message||'Could not refresh messages.';});
    }catch(error){threadStatus.textContent=error.message||'Could not open conversation.';}
    conversation.querySelector('form').onsubmit=async event=>{event.preventDefault();const input=conversation.querySelector('textarea'),button=conversation.querySelector('button'),text=input.value.trim();if(!text)return;button.disabled=true;threadStatus.textContent='Sending…';try{await call('sendSupportChatMessage')({uid,text});input.value='';threadStatus.textContent='Reply saved.';loadThreads();}catch(error){threadStatus.textContent=error.message||'Reply not sent.';}finally{button.disabled=false;}};
  }
  async function loadThreads(){
    if(!visible())return;status.textContent='Loading Support conversations…';
    try{const result=await call('listSupportChats')({});if(!visible())return;const rows=result.data?.threads||[];threads.innerHTML=rows.length?rows.map(row=>`<button type="button" class="owner-support-row${row.uid===activeUid?' active':''}" data-uid="${escape(row.uid)}"><strong>${escape(row.name)}</strong><small>${escape(row.email)} · ${escape(row.role)}</small><span>${escape(row.lastMessage)}</span></button>`).join(''):'<p class="owner-note">No Support conversations yet.</p>';threads.querySelectorAll('button').forEach((button,index)=>button.onclick=()=>openThread(rows[index].uid,rows[index].name,rows[index].email));status.textContent=`${rows.length} conversation${rows.length===1?'':'s'} shown. Messages are saved, not read receipts.`;}catch(error){status.textContent=error.message||'Could not load Support conversations.';}
  }
  section.querySelector('[data-support-refresh]').onclick=loadThreads;
  window.SchoolHubSupportInbox=loadThreads;
  setInterval(()=>{if(visible())loadThreads();else stop();},30000);
  firebase.auth().onAuthStateChanged(()=>{stop();activeUid='';conversation.innerHTML='<p class="owner-note">Choose a conversation to reply.</p>';threads.replaceChildren();});
})();
