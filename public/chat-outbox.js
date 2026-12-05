(() => {
  'use strict';
  const key = 'schoolhub-chat-outbox-v1';
  let entries;
  const active = new Set();
  const notify = () => window.dispatchEvent(new Event('schoolhub-chat-outbox-change'));
  window.addEventListener('storage', event => { if (event.key === key) { entries = undefined; notify(); } });
  function read() {
    if (entries) return entries;
    try { entries = JSON.parse(localStorage.getItem(key) || '[]'); } catch (_) { entries = []; }
    if (!Array.isArray(entries)) entries = [];
    entries = entries.filter(row => row && typeof row.id === 'string' && typeof row.uid === 'string'
      && typeof row.channel === 'string' && typeof row.thread === 'string' && typeof row.text === 'string');
    for (const row of entries) if (row.state === 'sending') row.state = 'saved';
    return entries;
  }
  function persist() {
    localStorage.setItem(key, JSON.stringify(read()));
    notify();
  }
  function list(uid, channel, thread) {
    return read().filter(row => row.uid === uid && row.channel === channel && (thread === undefined || row.thread === thread));
  }
  function save(uid, channel, thread, text, payload = {}) {
    if (!uid || !channel || !thread || !text || text.length > 2000) throw Error('Could not save this message on this device.');
    if (read().filter(row => row.uid === uid).length >= 50) throw Error('Device chat queue is full. Retry or remove pending messages first.');
    const row = { id: `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`,
      uid, channel, thread, text, payload, state: 'saved', at: Date.now() };
    read().push(row);
    try { persist(); } catch (error) { entries.pop(); throw Error('Could not save this message on this device. Check available storage.'); }
    return row;
  }
  function setState(id, state) {
    const row = read().find(item => item.id === id);
    if (!row) return;
    row.state = state;
    persist();
  }
  function remove(id) {
    entries = read().filter(row => row.id !== id);
    persist();
  }
  async function deliver(row, callable, payload) {
    if (!read().some(item => item.id === row.id)) return { sent: true };
    if (active.has(row.id)) return { sent: false, sending: true };
    if (navigator.onLine === false) { setState(row.id, 'saved'); return { sent: false, offline: true }; }
    active.add(row.id);
    setState(row.id, 'sending');
    try {
      const result = await callable({ ...(row.payload || payload), text: row.text, clientMessageId: row.id });
      remove(row.id);
      return { sent: true, result: result?.data };
    } catch (error) {
      setState(row.id, 'failed');
      return { sent: false, error };
    } finally { active.delete(row.id); }
  }
  window.SchoolHubChatOutbox = { list, save, deliver, discard: remove };
})();
