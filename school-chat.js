(() => {
  'use strict';
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const callable = name => firebase.functions().httpsCallable(name);
  const outbox = window.SchoolHubChatOutbox;
  let unsubscribe = null;
  let threadUnsubscribe = null;
  let pendingRefresh = null;
  let activeThread = '';
  let openToken = 0;
  let chatRows = [];
  let cloudRows = [], recipientReadAtMs = 0, activeHost = null;
  const threadKey = (studentId, parentUid) => parentUid ? `${parentUid}__${studentId}` : studentId;
  const unread = value => Math.max(0, Number(value) || 0);
  async function refreshParentChatUnread() {
    if (!document.querySelector('.parent-open-chat') || !firebase.auth().currentUser) return;
    try {
      const result = await callable('listParentChats')({});
      const counts = new Map((result.data?.chats || []).map(chat => [chat.studentId, unread(chat.unreadCount)]));
      document.querySelectorAll('.parent-open-chat').forEach(button => {
        const count = counts.get(button.dataset.studentId) || 0;
        button.textContent = count ? `Chat with school · ${count} unread` : 'Chat with school';
        button.setAttribute('aria-label', count ? `Chat with school, ${count} unread messages` : 'Chat with school');
      });
    } catch (_) { /* Keep the last confirmed count until the next refresh. */ }
  }
  function clearVisibleUnread(studentId, parentUid) {
    if (parentUid) {
      const row = chatRows.find(chat => chat.studentId === studentId && chat.parentUid === parentUid);
      if (row) row.unreadCount = 0;
      const button = [...document.querySelectorAll('.school-chat-inbox-row')].find(item => item.dataset.studentId === studentId && item.dataset.parentUid === parentUid);
      button?.querySelector('.chat-unread-label')?.remove();
      const total = chatRows.reduce((sum, chat) => sum + unread(chat.unreadCount), 0);
      const label = document.querySelector('.school-chat-unread-total');
      if (label) label.textContent = total ? `${total} unread for school` : 'All caught up';
    } else refreshParentChatUnread();
  }

  function stopLive() {
    if (unsubscribe) unsubscribe();
    if (threadUnsubscribe) threadUnsubscribe();
    if (pendingRefresh) clearTimeout(pendingRefresh);
    unsubscribe = null;
    threadUnsubscribe = null;
    pendingRefresh = null;
  }
  function schoolId() { return typeof currentSchoolId === 'string' ? currentSchoolId : ''; }
  function requestData(studentId, parentUid) {
    return { studentId, ...(parentUid ? { parentUid, expectedSchoolId: schoolId() } : {}) };
  }
  function messageHtml(row, uid) {
    const mine = row.senderUid === uid;
    const when = row.createdAt ? new Date(row.createdAt).toLocaleString() : 'Just now';
    return `<li class="school-chat-message${mine ? ' mine' : ''}"><strong>${escape(mine ? 'You' : row.senderName || 'School member')}</strong><p>${escape(row.text)}</p><small>${escape(when)}${mine ? ` · ${row.createdAtMs && recipientReadAtMs >= row.createdAtMs ? 'Read' : 'Confirmed in cloud'}` : ''}</small></li>`;
  }
  function showMessages(host, messages) {
    cloudRows = messages;
    const list = host.querySelector('.school-chat-messages');
    if (!list) return;
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 90;
    const uid = firebase.auth().currentUser?.uid || '';
    const saved = outbox?.list(uid, 'parent', activeThread) || [];
    list.innerHTML = (messages.length ? messages.map(row => messageHtml(row, uid)).join('')
      : '<li class="school-chat-empty">No messages yet. Send the first message to begin this conversation.</li>')
      + saved.map(row => `<li class="school-chat-message mine chat-outbox-item"><strong>You</strong><p>${escape(row.text)}</p><small>${row.state === 'failed' ? 'Failed—retry' : row.state === 'sending' ? 'Sending…' : 'Saved on this device'}</small>${row.state === 'failed' ? `<button type="button" data-chat-retry="${escape(row.id)}">Retry</button>` : ''}</li>`).join('');
    if (atBottom) list.scrollTop = list.scrollHeight;
  }
  async function sendSaved(row) {
    const result = await outbox.deliver(row, callable('sendParentChatMessage'), row.payload || {});
    if (result.sending) return;
    const state = activeHost?.querySelector('.school-chat-state');
    if (state && row.thread === activeThread) state.textContent = result.sent ? 'Message confirmed in cloud. Reading is not confirmed.'
      : result.offline ? 'Saved on this device. Will retry when connected.' : `Failed—retry. ${result.error?.message || 'Check your connection.'}`;
    if (result.sent && row.thread === activeThread && activeHost?.isConnected) {
      const payload = row.payload || {};
      openThread(activeHost, payload.studentId, payload.parentUid || '', true);
    }
  }
  window.addEventListener('schoolhub-chat-outbox-change', () => { if (activeHost?.isConnected) showMessages(activeHost, cloudRows); });
  function retrySaved() { const uid = firebase.auth().currentUser?.uid; if (!uid) return;
    for (const row of outbox?.list(uid, 'parent') || []) if (row.state === 'saved') sendSaved(row); }
  window.addEventListener('online', retrySaved);
  function listen(host, data, studentId, parentUid, token) {
    if (!data.hasThread || !data.schoolId) {
      pendingRefresh = setTimeout(() => {
        if (token === openToken && host.isConnected && !host.hidden) openThread(host, studentId, parentUid, true);
      }, 20000);
      return;
    }
    const threadRef = firebase.firestore().collection('schools').doc(data.schoolId)
      .collection('parentChats').doc(`${data.parentUid}__${studentId}`);
    threadUnsubscribe = threadRef.onSnapshot({ includeMetadataChanges: true }, snap => {
      if (token !== openToken || !host.isConnected) return;
      recipientReadAtMs = Number(snap.data()?.[parentUid ? 'parentReadAtMs' : 'schoolReadAtMs'] || 0);
      showMessages(host, cloudRows);
    });
    const ref = threadRef.collection('messages').orderBy('createdAt', 'desc').limit(100);
    unsubscribe = ref.onSnapshot({ includeMetadataChanges: true }, snapshot => {
      if (token !== openToken || !host.isConnected) return;
      const rows = snapshot.docs.reverse().map(doc => {
        const row = doc.data() || {};
        return { senderUid: row.senderUid, senderName: row.senderName, text: row.text,
          createdAt: row.createdAt?.toMillis?.() || 0, createdAtMs: Number(row.createdAtMs || 0) };
      });
      showMessages(host, rows);
      const state = host.querySelector('.school-chat-state');
      if (state) state.textContent = snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites ? 'Showing cached or pending messages; cloud status not confirmed.' : 'Messages confirmed in cloud. Reading is shown per message.';
    }, error => {
      const state = host.querySelector('.school-chat-state');
      if (state) state.textContent = error.message || 'Live updates paused. Use Refresh messages.';
    });
  }
  async function openThread(host, studentId, parentUid = '', background = false) {
    stopLive();
    const token = ++openToken;
    activeThread = threadKey(studentId, parentUid);
    activeHost = host;
    if (!background) {
      host.hidden = false;
      host.innerHTML = '<p class="school-chat-state" role="status">Opening conversation…</p>';
      host.scrollIntoView({ block: 'nearest' });
    }
    try {
      const response = await callable('getParentChat')(requestData(studentId, parentUid));
      if (token !== openToken || !host.isConnected) return;
      const data = response.data || {};
      recipientReadAtMs = Number(data.recipientReadAtMs || 0);
      clearVisibleUnread(studentId, parentUid);
      data.schoolId = data.schoolId || schoolId();
      const draft = background ? host.querySelector('.school-chat-compose textarea')?.value || '' : '';
      host.innerHTML = `<div class="school-chat-header"><div><h3>${escape(data.studentName || 'Learner')}</h3><p>${escape(parentUid ? data.parentEmail || 'Linked parent' : 'Chat with school')}</p></div><button type="button" class="school-chat-close" aria-label="Close chat">Close</button></div><p class="school-chat-state" role="status">Checking messages…</p><ol class="school-chat-messages" aria-label="Messages"></ol><form class="school-chat-compose"><label for="schoolChatDraft">Message</label><textarea id="schoolChatDraft" maxlength="2000" rows="3" placeholder="Write a message…" required></textarea><button type="submit">Send message</button></form><button type="button" class="school-chat-refresh">Refresh messages</button>`;
      showMessages(host, data.messages || []);
      host.querySelector('.school-chat-compose textarea').value = draft;
      host.querySelector('.school-chat-messages').addEventListener('click', event => {
        const id = event.target.closest('[data-chat-retry]')?.dataset.chatRetry;
        const row = outbox?.list(firebase.auth().currentUser?.uid, 'parent', activeThread).find(item => item.id === id);
        if (row) sendSaved(row);
      });
      host.querySelector('.school-chat-close').onclick = () => { stopLive(); ++openToken; host.hidden = true; activeThread = ''; };
      host.querySelector('.school-chat-refresh').onclick = () => openThread(host, studentId, parentUid, true);
      host.querySelector('.school-chat-compose').onsubmit = async event => {
        event.preventDefault();
        const form = event.currentTarget;
        const input = form.querySelector('textarea');
        const button = form.querySelector('button');
        const text = input.value.trim();
        if (!text) return;
        button.disabled = true;
        const state = host.querySelector('.school-chat-state');
        state.textContent = 'Saving on this device…';
        try {
          const row = outbox.save(firebase.auth().currentUser?.uid, 'parent', threadKey(studentId, parentUid), text, requestData(studentId, parentUid));
          input.value = '';
          state.textContent = 'Saved on this device.';
          await sendSaved(row);
        } catch (error) {
          state.textContent = error.message || 'Could not save on this device.';
        } finally { button.disabled = false; }
      };
      listen(host, data, studentId, parentUid, token);
    } catch (error) {
      if (token === openToken && host.isConnected) host.innerHTML = `<p role="alert">${escape(error.message || 'Could not open chat. Check your connection and try again.')}</p><button type="button" class="school-chat-refresh">Retry</button>`;
      host.querySelector('.school-chat-refresh')?.addEventListener('click', () => openThread(host, studentId, parentUid));
    }
  }

  async function renderSchoolChat() {
    const host = document.getElementById('schoolChatApp');
    if (!host || !schoolId()) return;
    stopLive();
    host.innerHTML = '<p role="status">Loading parent conversations…</p>';
    try {
      const response = await callable('listParentChats')({ expectedSchoolId: schoolId() });
      if (!host.isConnected || host.closest('.view')?.classList.contains('hidden')) return;
      const chats = response.data?.chats || [];
      chatRows = chats;
      const totalUnread = chats.reduce((sum, chat) => sum + unread(chat.unreadCount), 0);
      host.innerHTML = `<div class="school-chat-layout"><div class="school-chat-inbox"><div class="school-chat-inbox-head"><h3>Conversations</h3><button type="button" class="school-chat-list-refresh">Refresh</button></div><p class="school-chat-unread-total">${totalUnread ? `${totalUnread} unread for school` : 'All caught up'}</p>${chats.length ? chats.map(chat => `<button type="button" class="school-chat-inbox-row" data-student-id="${escape(chat.studentId)}" data-parent-uid="${escape(chat.parentUid)}"><strong>${escape(chat.studentName)}</strong><span>${escape(chat.parentEmail || 'Linked parent')}</span>${chat.unreadCount ? `<b class="chat-unread-label">${escape(chat.unreadCount)} unread</b>` : ''}<small>${escape(chat.lastMessage || 'No messages yet')}</small></button>`).join('') : '<p class="school-chat-empty">No conversations yet. Linked parents can start a chat from their portal. Head Teachers can also open Chat beside a linked family in Parent Portal.</p>'}</div><div id="schoolChatThread" class="school-chat-thread"><p class="school-chat-empty">Choose a conversation to read or send messages.</p></div></div>`;
      host.querySelector('.school-chat-list-refresh').onclick = renderSchoolChat;
      host.querySelectorAll('.school-chat-inbox-row').forEach(button => button.onclick = () => openThread(host.querySelector('#schoolChatThread'), button.dataset.studentId, button.dataset.parentUid));
      const intent = window.schoolHubChatIntent;
      window.schoolHubChatIntent = null;
      if (intent?.studentId && intent?.parentUid) openThread(host.querySelector('#schoolChatThread'), intent.studentId, intent.parentUid);
      else if (activeThread) {
        const found = chats.find(chat => `${chat.parentUid}__${chat.studentId}` === activeThread);
        if (found) openThread(host.querySelector('#schoolChatThread'), found.studentId, found.parentUid);
      }
    } catch (error) {
      host.innerHTML = `<p role="alert">${escape(error.message || 'Could not load parent chats. Check your connection and retry.')}</p><button type="button" class="school-chat-list-refresh">Retry</button>`;
      host.querySelector('button').onclick = renderSchoolChat;
    }
  }

  window.openParentChat = studentId => {
    const host = document.getElementById('parentChatPanel');
    if (host && studentId) openThread(host, studentId);
  };
  window.renderSchoolChat = renderSchoolChat;
  window.refreshParentChatUnread = refreshParentChatUnread;
  setInterval(() => { if (document.visibilityState === 'visible') refreshParentChatUnread(); }, 30000);
  window.stopSchoolChatLive = stopLive;
  if (window.firebase?.auth) firebase.auth().onAuthStateChanged(() => {
    stopLive(); ++openToken; activeThread = '';
    activeHost = null; cloudRows = [];
    const host = document.getElementById('parentChatPanel');
    if (host) host.hidden = true;
    retrySaved();
  });
})();
