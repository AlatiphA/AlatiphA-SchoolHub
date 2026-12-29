// Head Teacher admissions view only. Public applicants use admissions.html.
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const panel = byId('admissionsSetupPanel');
  if (!panel) return;
  const status = byId('admissionsSetupStatus');
  const form = byId('admissionsSettingsForm');
  const classSelect = byId('admissionsClass');
  let school = '', foundation = null, classConfig = null, loading = 0;
  let reviewCursor = '', reviewBusy = false;
  const say = message => { status.textContent = message; };
  const reviewSay = message => { byId('admissionsReviewStatus').textContent = message; };
  const call = async (name, data = {}) => (await firebase.functions().httpsCallable(name)({ expectedSchoolId: school, ...data })).data;
  const stillHere = token => token === loading && school === currentSchoolId && isHeadTeacher();

  function showState() {
    byId('admissionsTogglePortal').textContent = foundation?.publicEnabled ? 'Close public portal' : 'Enable public portal';
    const link = byId('admissionsPublicLink');
    link.replaceChildren();
    if (!foundation?.publicCode) return;
    const anchor = document.createElement('a');
    anchor.href = new URL('admissions.html?school=' + encodeURIComponent(foundation.publicCode), location.href).href;
    anchor.textContent = 'School application link';
    anchor.rel = 'noopener';
    link.append(anchor, document.createTextNode(foundation.publicEnabled ? ' · Portal enabled; the saved dates still control submissions.' : ' · Portal closed.'));
  }

  function populateClasses() {
    const previous = classSelect.value;
    classSelect.replaceChildren(new Option('Select class', ''));
    for (const item of DB.get(KEYS.classes, [])) {
      if (item?.id && item?.name) classSelect.add(new Option(item.name, item.id));
    }
    if ([...classSelect.options].some(option => option.value === previous)) classSelect.value = previous;
  }

  async function loadClass() {
    const token = ++loading, selected = classSelect.value;
    classConfig = null;
    byId('admissionsCapacity').value = '';
    byId('admissionsWarningAt').value = '';
    byId('admissionsClassAccepting').checked = false;
    if (!selected || !foundation?.configured) return;
    try {
      const result = await call('getAdmissionClassConfig', { classId: selected });
      if (!stillHere(token) || classSelect.value !== selected) return;
      classConfig = result;
      byId('admissionsCapacity').value = result.capacity || '';
      byId('admissionsWarningAt').value = result.warningAt || '';
      byId('admissionsClassAccepting').checked = result.accepting === true;
    } catch (error) { if (stillHere(token)) say(error.message || 'Could not load this class.'); }
  }

  async function load() {
    const token = ++loading;
    say('Loading admissions settings…');
    try {
      const result = await call('getAdmissionFoundation');
      if (!stillHere(token)) return;
      foundation = result;
      form.hidden = false;
      byId('admissionsYear').value = result.academicYear || DB.get(KEYS.settings, {}).currentYear || '';
      byId('admissionsOpens').value = result.opensOn || '';
      byId('admissionsCloses').value = result.closesOn || '';
      byId('admissionsInstructions').value = result.publicInstructions || '';
      byId('admissionsPrivacyNotice').value = result.privacyNotice || '';
      byId('admissionsPrivacyVersion').value = result.privacyVersion || '';
      populateClasses();
      showState();
      say(result.publicEnabled ? 'The portal is enabled for the saved period.' : 'The public portal is closed.');
      if (classSelect.value) await loadClass();
    } catch (error) { if (stillHere(token)) say(error.message || 'Could not load admissions settings.'); }
  }

  function render() {
    const allowed = !!currentSchoolId && isHeadTeacher();
    panel.hidden = !allowed;
    if (!allowed) { school = ''; foundation = null; form.hidden = true; ++loading; byId('admissionsReviewList').replaceChildren(); return; }
    if (school !== currentSchoolId) {
      school = currentSchoolId; foundation = null; form.hidden = true; reviewCursor = '';
      byId('admissionsReviewList').replaceChildren(); load();
    }
  }

  const dateText = value => {
    const seconds = value?.seconds ?? value?._seconds;
    return Number.isFinite(Number(seconds)) && seconds !== undefined
      ? new Date(Number(seconds) * 1000).toLocaleDateString() : '';
  };
  const paragraph = (box, value) => {
    const p = document.createElement('p'); p.textContent = value; box.append(p);
  };
  const action = (box, label, handler) => {
    const button = document.createElement('button'); button.type = 'button';
    button.className = 'btn-secondary'; button.textContent = label;
    button.addEventListener('click', handler); box.append(button); return button;
  };

  async function downloadDocument(app, index) {
    const context = school;
    reviewSay('Preparing private document…');
    try {
      const result = await call('getAdmissionDocument', { applicationId: app.id, index });
      if (context !== school) return;
      const bytes = Uint8Array.from(atob(result.base64), char => char.charCodeAt(0));
      const blob = new Blob([bytes], { type: result.contentType });
      const url = URL.createObjectURL(blob), anchor = document.createElement('a');
      anchor.href = url; anchor.download = `${app.reference || 'application'}-${result.type || 'document'}.${result.contentType === 'application/pdf' ? 'pdf' : result.contentType === 'image/png' ? 'png' : result.contentType === 'image/webp' ? 'webp' : 'jpg'}`;
      anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 60000);
      reviewSay('Private document download started.');
    } catch (error) { if (context === school) reviewSay(error.message || 'Could not download the document.'); }
  }

  async function decide(app, decision, feedback) {
    if (!confirm(`${decision === 'accepted' ? 'Award a place to' : 'Decline'} ${app.child?.name || 'this child'}?`)) return;
    const context = school; reviewSay('Saving decision…');
    feedback.textContent = 'Saving decision…'; feedback.dataset.kind = 'progress';
    try {
      await call('decideAdmission', { applicationId: app.id, expectedRevision: app.revision, decision });
      if (context === school) { await loadReviews(true); reviewSay('Decision saved. Contact the family, then mark it sent.'); }
    } catch (error) {
      if (context === school) {
        const message = String(error?.code || '').includes('resource-exhausted')
          ? 'This class is at capacity. No place was awarded.'
          : error.message || 'Could not save the decision.';
        feedback.textContent = message; feedback.dataset.kind = 'error'; reviewSay(message);
      }
    }
  }

  async function markSent(app, method) {
    if (!method) { reviewSay('Choose how the family was contacted.'); return; }
    if (!confirm(`Confirm the ${app.status} decision has already reached this family?`)) return;
    const context = school; reviewSay('Recording family contact…');
    try {
      await call('markAdmissionDecisionSent', { applicationId: app.id,
        expectedRevision: app.revision, contactMethod: method });
      if (context === school) { await loadReviews(true); reviewSay('Decision sent recorded. Declined applications are scheduled for deletion after one calendar month.'); }
    } catch (error) { if (context === school) reviewSay(error.message || 'Could not record the contact.'); }
  }

  async function linkStudent(app, studentId) {
    if (!studentId) { reviewSay('Choose the matching pupil in the Student Register.'); return; }
    if (!confirm(`Link this accepted application to the selected pupil record? Check the name and date of birth first.`)) return;
    const context = school; reviewSay('Linking pupil record…');
    try {
      await call('linkAdmissionStudent', { applicationId: app.id,
        expectedRevision: app.revision, studentId });
      if (context === school) { await loadReviews(true); reviewSay('Accepted application linked to its pupil record.'); }
    } catch (error) { if (context === school) reviewSay(error.message || 'Could not link the pupil.'); }
  }

  function renderApplication(app) {
    const card = document.createElement('details'); card.className = 'admissions-review-card';
    const summary = document.createElement('summary');
    summary.textContent = `${app.child?.name || 'Unnamed child'} · ${app.reference || app.id} · ${app.status}`;
    card.append(summary);
    const body = document.createElement('div'); body.className = 'admissions-review-body'; card.append(body);
    const classes = DB.get(KEYS.classes, []), cls = classes.find(item => item.id === app.classId);
    paragraph(body, `Class: ${cls?.name || app.classId} · Year: ${app.academicYear}`);
    paragraph(body, `Child: ${app.child?.name || ''} · DOB: ${app.child?.dob || ''} · Sex: ${app.child?.gender || ''}`);
    if (app.child?.supportDetails || app.child?.disabilityCategory) paragraph(body, `Support: ${app.child.disabilityCategory || ''} ${app.child.supportDetails || ''}`);
    paragraph(body, `Guardian: ${app.guardian?.name || ''} · ${app.guardian?.relationship || ''}`);
    paragraph(body, `Phone: ${app.guardian?.phone || ''} · Email: ${app.guardian?.email || ''}`);
    paragraph(body, `Address: ${app.guardian?.address || ''}`);
    (app.documents || []).forEach((file, index) => action(body,
      `Download ${file.type || 'document'} (${Math.round((file.size || 0) / 1024)} KB)`, () => downloadDocument(app, index)));
    if (app.status === 'submitted') {
      const feedback = document.createElement('p'); feedback.className = 'admissions-review-feedback';
      feedback.setAttribute('role', 'alert');
      action(body, 'Award place', () => decide(app, 'accepted', feedback));
      action(body, 'Decline', () => decide(app, 'rejected', feedback));
      body.append(feedback);
    } else if (['accepted', 'rejected'].includes(app.status) && !app.decisionSentAt) {
      const label = document.createElement('label'); label.textContent = 'How the family was contacted';
      const select = document.createElement('select');
      for (const [value, text] of [['', 'Choose method'], ['phone', 'Phone'], ['email', 'Email'],
        ['whatsapp', 'WhatsApp'], ['in_person', 'In person'], ['other', 'Other']]) select.add(new Option(text, value));
      label.append(select); body.append(label);
      action(body, 'Mark decision sent', () => markSent(app, select.value));
    } else if (app.decisionSentAt) {
      paragraph(body, `Decision sent: ${dateText(app.decisionSentAt)}${app.deleteAfter ? ` · Delete after: ${dateText(app.deleteAfter)}` : ''}`);
    }
    if (app.status === 'accepted' && !app.studentId) {
      const candidates = DB.get(KEYS.students, []).filter(student => student.classId === app.classId
        && student.dob === app.child?.dob && String(student.name || '').trim().replace(/\s+/g, ' ').toLowerCase()
          === String(app.child?.name || '').trim().replace(/\s+/g, ' ').toLowerCase());
      if (candidates.length) {
        const label = document.createElement('label'); label.textContent = 'Link to pupil after enrolment';
        const select = document.createElement('select'); select.add(new Option('Choose matching pupil', ''));
        for (const student of candidates) select.add(new Option(`${student.name} · ${student.dob}`, student.id));
        label.append(select); body.append(label);
        action(body, 'Link pupil record', () => linkStudent(app, select.value));
      } else paragraph(body, 'After enrolment, add the matching pupil to the Student Register, sync, then reload applications to link the record.');
    } else if (app.studentId) paragraph(body, 'Linked to an active pupil record.');
    byId('admissionsReviewList').append(card);
  }

  async function loadReviews(reset = false) {
    if (!school || reviewBusy) return;
    if (reset) { reviewCursor = ''; byId('admissionsReviewList').replaceChildren(); }
    const context = school; reviewBusy = true; reviewSay('Loading applications…');
    byId('admissionsLoadReviews').disabled = true; byId('admissionsMoreReviews').disabled = true;
    try {
      const result = await call('listAdmissionReviews', reviewCursor ? { cursor: reviewCursor } : {});
      if (context !== school) return;
      result.applications.forEach(renderApplication);
      reviewCursor = result.nextCursor || '';
      byId('admissionsMoreReviews').hidden = !reviewCursor;
      reviewSay(result.applications.length ? 'Applications loaded. Open a row to review it.' : 'No more applications.');
    } catch (error) { if (context === school) reviewSay(error.message || 'Could not load applications.'); }
    finally { reviewBusy = false; byId('admissionsLoadReviews').disabled = false; byId('admissionsMoreReviews').disabled = false; }
  }

  byId('admissionsUseNoticeDraft').addEventListener('click', () => {
    if (!school) return;
    const schoolName = DB.get(KEYS.settings, {}).schoolName || 'The school';
    byId('admissionsPrivacyNotice').value = `${schoolName} collects the child's name, date of birth, sex, previous school and class, support information, guardian contact and address details, and any optional documents you upload. Authorised school staff use these details to review the application and contact your family about a decision. Submission does not guarantee a place. Unfinished online submissions and partial uploads are scheduled for deletion once at least seven days old and not retried in the previous day. Unsuccessful online applications and uploaded documents are scheduled for deletion one calendar month after the school records that it sent the decision to the family. The school must also remove unsuccessful paper forms and copies received by email or WhatsApp under the same policy. Accepted applications are retained under the school's existing pupil-record retention policy. Contact the school office to request access to or correction of your information.`;
    byId('admissionsPrivacyVersion').value = `Admissions ${byId('admissionsYear').value.trim() || '2026/2027'}`;
    say('Draft inserted. Review it with the school, then save settings. The portal remains closed.');
  });
  byId('admissionsLoadReviews').addEventListener('click', () => loadReviews(true));
  byId('admissionsMoreReviews').addEventListener('click', () => loadReviews());

  byId('admissionsLoadSettings').addEventListener('click', () => { if (school) load(); });
  classSelect.addEventListener('change', loadClass);
  byId('admissionsSaveSettings').addEventListener('click', async () => {
    if (!school || !foundation) return;
    const button = byId('admissionsSaveSettings'), context = school;
    button.disabled = true; say('Saving admissions settings…');
    try {
      const result = await call('saveAdmissionFoundation', {
        expectedRevision: foundation.revision || 0, academicYear: byId('admissionsYear').value.trim(),
        opensOn: byId('admissionsOpens').value, closesOn: byId('admissionsCloses').value,
        publicInstructions: byId('admissionsInstructions').value,
        privacyNotice: byId('admissionsPrivacyNotice').value, privacyVersion: byId('admissionsPrivacyVersion').value
      });
      if (context !== currentSchoolId) return;
      foundation = result; classConfig = null; showState();
      say('Settings saved. The portal is closed until you enable it again.');
      if (classSelect.value) await loadClass();
    } catch (error) { if (context === currentSchoolId) say(error.message || 'Could not save admissions settings.'); }
    finally { button.disabled = false; }
  });
  byId('admissionsSaveClass').addEventListener('click', async () => {
    if (!school || !foundation?.configured || !classSelect.value) { say('Save admissions settings and choose a class first.'); return; }
    const button = byId('admissionsSaveClass'), context = school;
    button.disabled = true; say('Saving class admissions settings…');
    try {
      classConfig = await call('saveAdmissionClassConfig', {
        classId: classSelect.value, expectedRevision: classConfig?.revision || 0,
        capacity: Number(byId('admissionsCapacity').value), warningAt: Number(byId('admissionsWarningAt').value),
        accepting: byId('admissionsClassAccepting').checked
      });
      if (context === currentSchoolId) say('Class saved. Choose and save each other class that should accept applications.');
    } catch (error) { if (context === currentSchoolId) say(error.message || 'Could not save this class.'); }
    finally { button.disabled = false; }
  });
  byId('admissionsTogglePortal').addEventListener('click', async () => {
    if (!school || !foundation?.configured) { say('Save admissions settings first.'); return; }
    const button = byId('admissionsTogglePortal'), context = school;
    button.disabled = true; say('Checking the portal settings…');
    try {
      foundation = await call('setAdmissionPortalState', {
        expectedRevision: foundation.revision, enabled: !foundation.publicEnabled,
        acceptingClassId: classSelect.value
      });
      if (context === currentSchoolId) { showState(); say(foundation.publicEnabled ? 'Portal enabled. Share the school application link.' : 'Portal closed. Existing applications remain saved.'); }
    } catch (error) { if (context === currentSchoolId) say(error.message || 'Could not change the portal state.'); }
    finally { button.disabled = false; }
  });

  window.renderAdmissionsSetup = render;
  if (!byId('view-admissions')?.classList.contains('hidden')) render();
})();
