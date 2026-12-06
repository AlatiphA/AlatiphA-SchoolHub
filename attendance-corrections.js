(() => {
  'use strict';
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const labels = {P:'Present',A:'Absent',L:'Late',E:'Excused',O:'On Leave',S:'On Strike',present:'Present',absent:'Absent',late:'Late'};
  const mark = value => labels[value] || (value ? String(value) : 'Unmarked');
  const panels = {students:'studentAttendanceHistory',teachers:'teacherAttendanceHistory','non-teaching':'nonTeachingAttendanceHistory'};
  let requestSequence = 0;
  function context(mode) {
    const settings = DB.get(KEYS.settings, {});
    const term = settings.currentTerm, year = settings.currentYear;
    const date = document.getElementById(mode==='students'?'attendanceDate':mode==='teachers'?'teacherAttendanceDate':'nonTeachingAttendanceDate')?.value;
    const classId = mode==='students' ? document.getElementById('attendanceClassSelect')?.value : '';
    if (!term || !year || !date || (mode==='students' && !classId)) return null;
    const key = mode==='students' ? attendanceKey(classId,term,year,date)
      : mode==='teachers' ? teacherAttendanceKey(term,year,date) : nonTeachingAttendanceKey(term,year,date);
    return {field:mode==='students'?'attendance':'teacherAttendance',key,date,classId};
  }
  async function openHistory(mode) {
    const panel=document.getElementById(panels[mode]),target=context(mode);
    if (!panel) return;
    panel.classList.remove('hidden');
    if (!target) { panel.innerHTML='<p role="status">Choose a class and date first.</p>'; return; }
    const token=++requestSequence, school=currentSchoolId, generation=sessionGeneration;
    panel.innerHTML=`<h3>Correction history · ${escape(target.date)}</h3><p role="status">Loading confirmed corrections…</p>`;
    try {
      const response=await firebase.functions().httpsCallable('getAttendanceCorrectionHistory')({expectedSchoolId:school,field:target.field,key:target.key});
      if (token!==requestSequence || school!==currentSchoolId || generation!==sessionGeneration || !panel.isConnected || panel.classList.contains('hidden')) return;
      const events=response.data?.events || [];
      const people=mode==='students' ? DB.get(KEYS.students,[]) : DB.get(KEYS.staff,[]);
      const names=new Map(people.map(person=>[String(person.id),String(person.name||person.id)]));
      panel.innerHTML=`<h3>Correction history · ${escape(target.date)}</h3>${events.length?`<p class="hint">Latest ${events.length} confirmed change${events.length===1?'':'s'}.</p><div class="table-scroll"><table class="grades-table attendance-history-table"><thead><tr><th>Person</th><th>Old mark</th><th>New mark</th><th>Reason</th><th>Changed by</th><th>Time</th></tr></thead><tbody>${events.map(event=>`<tr><td>${escape(names.get(event.personId)||event.personId)}</td><td>${escape(mark(event.oldMark))}</td><td>${escape(mark(event.newMark))}</td><td>${escape(event.reason)}</td><td>${escape(event.changedBy)}</td><td>${escape(event.atMs?new Date(event.atMs).toLocaleString():'Time unavailable')}</td></tr>`).join('')}</tbody></table></div>`:'<p role="status">No confirmed mark corrections for this register and date.</p>'}`;
    } catch(error) { if(token===requestSequence && panel.isConnected)panel.innerHTML=`<p role="alert">${escape(error.message||'Could not load correction history. Reconnect and retry.')}</p>`; }
  }
  document.querySelectorAll('.attendance-history-open').forEach(button=>button.addEventListener('click',()=>openHistory(button.dataset.register)));
  for(const id of ['attendanceDate','attendanceClassSelect','teacherAttendanceDate','nonTeachingAttendanceDate'])document.getElementById(id)?.addEventListener('change',()=>{
    requestSequence++;
    Object.values(panels).forEach(panelId=>document.getElementById(panelId)?.classList.add('hidden'));
  });
})();
