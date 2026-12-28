// Head Teacher setup only. Public applicants use admissions.html.
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const panel = byId('admissionsSetupPanel');
  if (!panel) return;
  const status = byId('admissionsSetupStatus');
  const form = byId('admissionsSettingsForm');
  const classSelect = byId('admissionsClass');
  let school = '', foundation = null, classConfig = null, loading = 0;
  const say = message => { status.textContent = message; };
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
    if (!allowed) { school = ''; foundation = null; form.hidden = true; ++loading; return; }
    if (school !== currentSchoolId) { school = currentSchoolId; foundation = null; form.hidden = true; load(); }
  }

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
  if (!byId('view-setup')?.classList.contains('hidden')) render();
})();
