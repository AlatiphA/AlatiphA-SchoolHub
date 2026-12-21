(() => {
  'use strict';
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const callable = name => firebase.functions().httpsCallable(name);
  let sequence = 0;
  const host = () => document.getElementById('attendanceFollowUpApp');
  const visible = () => !document.getElementById('attendanceFollowUpPanel')?.classList.contains('hidden')
    && !document.getElementById('view-attendance')?.classList.contains('hidden');
  const statusText = status => status === 'closed' ? 'Resolved' : status === 'awaiting' ? 'Awaiting response' : 'Follow-up needed';
  const rowHtml = row => `<article class="absence-followup-row" data-student-id="${escape(row.studentId)}">
    <div class="absence-followup-row-head"><div><h4>${escape(row.studentName)}</h4><p>Confirmed absent · ${escape(row.date)}</p></div><span class="absence-followup-state ${escape(row.status)}">${statusText(row.status)}</span></div>
    <p class="absence-followup-parents">${row.parents.length ? `Linked parent${row.parents.length===1?'':'s'}: ${row.parents.map(parent => escape(parent.email || 'Parent account')).join(', ')}` : 'No linked parent account. Ask the Head Teacher to invite this learner’s parent.'}</p>
    ${row.parents.map(parent => `<button type="button" class="btn-secondary absence-followup-chat" data-parent-uid="${escape(parent.uid)}" data-student-id="${escape(row.studentId)}">Open Parent Chat · ${escape(parent.email || 'Parent')}</button>`).join('')}
    <div class="absence-followup-fields"><label>Contact method<select class="absence-followup-method"><option value="none">Not contacted</option><option value="parent-chat">Parent Chat</option><option value="phone">Phone</option><option value="email">Email</option><option value="in-person">In person</option></select></label>
    <label>Follow-up status<select class="absence-followup-status"><option value="needed">Follow-up needed</option><option value="awaiting">Awaiting response</option><option value="closed">Resolved</option></select></label></div>
    <label>Parent response or next step<textarea class="absence-followup-response" maxlength="1500" rows="2" placeholder="Record what the parent said, or the next action needed.">${escape(row.response)}</textarea></label>
    <div class="absence-followup-actions"><button type="button" class="btn-primary absence-followup-save">Save follow-up</button><span role="status" class="absence-followup-message">${row.updatedAt ? `Last saved in cloud by ${escape(row.updatedBy || 'school staff')}` : 'No follow-up recorded yet.'}</span></div>
  </article>`;
  function applySavedValues(row, node) {
    node.querySelector('.absence-followup-method').value = row.contactMethod || 'none';
    node.querySelector('.absence-followup-status').value = row.status || 'needed';
  }
  async function renderAbsenceFollowUps() {
    const root = host();
    if (!root || !visible() || !currentSchoolId) return;
    const previous = root.querySelector('#absenceFollowUpDate')?.value;
    const date = attendanceNearestOpenDate(
      DB.get(KEYS.settings, {}).currentTerm,
      DB.get(KEYS.settings, {}).currentYear,
      previous || document.getElementById('attendanceSummaryDate')?.value || attendanceDateToday()
    );
    const token = ++sequence, school = currentSchoolId, generation = sessionGeneration;
    root.innerHTML = `<div class="absence-followup-head"><div><h3>Absence follow-up</h3><p class="hint">Only absences confirmed in the cloud appear here. Open Parent Chat to contact a linked parent, then save their response or your next step.</p></div><label>Date<input id="absenceFollowUpDate" type="date" value="${escape(date)}"></label></div><p class="absence-followup-list-state" role="status">${date ? 'Checking confirmed absences…' : 'No open school day is configured within this term. Check Setup and the school calendar.'}</p><div class="absence-followup-list"></div>`;
    const dateInput = root.querySelector('#absenceFollowUpDate');
    installAttendanceDateNavigator('absenceFollowUpDate', renderAbsenceFollowUps);
    if (!date) return;
    try {
      const result = await callable('listAbsenceFollowUps')({expectedSchoolId:school,date});
      if (token!==sequence || school!==currentSchoolId || generation!==sessionGeneration || !visible()) return;
      const data = result.data || {}, rows = data.rows || [], list = root.querySelector('.absence-followup-list');
      rows.sort((a,b) => ({needed:0,awaiting:1,closed:2}[a.status] ?? 0)-({needed:0,awaiting:1,closed:2}[b.status] ?? 0) || a.studentName.localeCompare(b.studentName));
      root.querySelector('.absence-followup-list-state').textContent = `${rows.length} confirmed pupil absence${rows.length===1?'':'s'} · ${data.term || ''} ${data.year || ''}${data.truncated?' · Showing the first 500':''}`;
      list.innerHTML = rows.length ? rows.map(rowHtml).join('') : '<p class="empty">No confirmed pupil absences for this date. Device-only marks will appear after cloud confirmation.</p>';
      rows.forEach(row => applySavedValues(row,list.querySelector(`[data-student-id="${CSS.escape(row.studentId)}"]`)));
      list.addEventListener('click', async event => {
        const chat = event.target.closest('.absence-followup-chat');
        if (chat) { window.schoolHubChatIntent = {studentId:chat.dataset.studentId,parentUid:chat.dataset.parentUid}; showView('school-chat'); return; }
        const button = event.target.closest('.absence-followup-save');
        if (!button) return;
        const card = button.closest('.absence-followup-row'), message = card.querySelector('.absence-followup-message');
        const status = card.querySelector('.absence-followup-status').value;
        const response = card.querySelector('.absence-followup-response').value.trim();
        if (status==='closed' && !response) { message.textContent = 'Record the parent response or resolution before marking this resolved.'; return; }
        button.disabled = true; message.textContent = 'Saving follow-up in cloud…';
        try {
          await callable('saveAbsenceFollowUp')({expectedSchoolId:school,studentId:card.dataset.studentId,date,status,
            contactMethod:card.querySelector('.absence-followup-method').value,response});
          if (school!==currentSchoolId || generation!==sessionGeneration || !card.isConnected) return;
          card.querySelector('.absence-followup-state').className = `absence-followup-state ${status}`;
          card.querySelector('.absence-followup-state').textContent = statusText(status);
          message.textContent = 'Follow-up confirmed in cloud.';
        } catch (error) { if (card.isConnected) message.textContent = error.message || 'Could not save. Check your connection and retry.'; }
        finally { if (card.isConnected) button.disabled = false; }
      });
    } catch (error) {
      if (token===sequence && root.isConnected && visible()) root.querySelector('.absence-followup-list-state').textContent = error.message || 'Could not load confirmed absences. Reconnect and try again.';
    }
  }
  window.renderAbsenceFollowUps = renderAbsenceFollowUps;
})();
