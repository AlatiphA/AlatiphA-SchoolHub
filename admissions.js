(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const status = byId('pageStatus'), form = byId('applicationForm');
  const code = new URLSearchParams(location.search).get('school')
    || location.pathname.match(/\/admissions\/([A-F0-9]{32})\/?$/)?.[1] || '';
  let portal = null;
  const requestKey = 'schoolhub-admission-request-' + code;
  const newId = () => crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
  const requestId = () => {
    try { let value = sessionStorage.getItem(requestKey); if (!value) { value = newId(); sessionStorage.setItem(requestKey, value); } return value; }
    catch (_) { return newId(); }
  };
  const clearRequest = () => { try { sessionStorage.removeItem(requestKey); } catch (_) {} };
  const say = message => { status.textContent = message; };

  async function call(name, data) {
    const result = await firebase.functions().httpsCallable(name)(data);
    return result.data;
  }

  async function load() {
    if (!/^[A-F0-9]{32}$/.test(code)) { say('This school admissions link is unavailable. Ask the school for its current link.'); return; }
    try {
      if (!firebase.apps.length) firebase.initializeApp(globalThis.FIREBASE_CONFIG);
      const result = await call('resolveAdmissionPortal', { code });
      if (!result?.available) { say(result?.message || 'Admissions are not accepting applications at this time.'); return; }
      portal = result;
      byId('schoolName').textContent = result.schoolName || 'School admissions';
      byId('schoolInstructions').textContent = result.instructions || 'Complete one application for each child.';
      byId('admissionYear').textContent = 'Academic year ' + result.academicYear;
      byId('schoolPrivacyNotice').textContent = result.privacyNotice;
      const select = byId('classOption');
      for (const item of result.classes) select.add(new Option(item.name, item.optionCode));
      byId('admissionFormDownloads').hidden = false;
      form.hidden = false;
      say('Applications are open. Complete the form below.');
    } catch (_) { say('Could not check admissions right now. Check your connection and reopen the school link.'); }
  }

  async function downloadForm(fillable) {
    if (!portal) return;
    const buttons = [byId('downloadFillableForm'), byId('downloadPrintableForm')];
    const pdfStatus = byId('pdfStatus');
    buttons.forEach(button => { button.disabled = true; });
    pdfStatus.textContent = 'Preparing the school’s blank PDF form…';
    try {
      const branding = await call('getAdmissionFormBranding', { code });
      if (!branding?.available) throw Error('The school admissions form is unavailable right now.');
      if (branding.privacyVersion !== portal.privacyVersion || branding.privacyNotice !== portal.privacyNotice) {
        throw Error('The school admissions notice changed. Reload this page before downloading the form.');
      }
      if (branding.logoDataUrl) {
        try {
          const image = new Image();
          if (typeof image.decode === 'function') {
            image.src = branding.logoDataUrl;
            await image.decode();
          } else {
            await new Promise((resolve, reject) => {
              image.onload = resolve; image.onerror = reject; image.src = branding.logoDataUrl;
            });
          }
          if (!image.naturalWidth || !image.naturalHeight) throw Error('Logo has no dimensions');
          const scale = Math.min(1, 384 / Math.max(image.naturalWidth, image.naturalHeight));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
          canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
          branding.logoDataUrl = canvas.toDataURL('image/png');
        } catch (_) { branding.logoDataUrl = ''; }
      }
      await window.SchoolHubLibraries.loadJspdf();
      const result = window.SchoolHubAdmissionsPdf.generate(window.jspdf, branding, portal.classes,
        portal.academicYear, fillable);
      result.pdf.save(result.filename);
      pdfStatus.textContent = `${fillable ? 'Fillable' : 'Printable'} PDF download started. Open it in a PDF viewer to ${fillable ? 'fill and save it' : 'print it'}.`;
      if (branding.logoAvailable && !result.logoIncluded) pdfStatus.textContent += ' The saved school logo could not be placed in this copy.';
    } catch (error) {
      pdfStatus.textContent = error?.message || 'Could not prepare the form. Check your connection and retry.';
    } finally { buttons.forEach(button => { button.disabled = false; }); }
  }
  byId('downloadFillableForm').addEventListener('click', () => downloadForm(true));
  byId('downloadPrintableForm').addEventListener('click', () => downloadForm(false));

  byId('childDob').addEventListener('change', () => {
    const value = byId('childDob').value, year = value ? new Date(value + 'T00:00:00Z') : null;
    const today = new Date();
    if (!year || Number.isNaN(year.getTime()) || year > today) { byId('childAge').textContent = ''; return; }
    let age = today.getUTCFullYear() - year.getUTCFullYear();
    if (today.getUTCMonth() < year.getUTCMonth() || today.getUTCMonth() === year.getUTCMonth() && today.getUTCDate() < year.getUTCDate()) age--;
    byId('childAge').textContent = 'Approximate age: ' + age + ' years. Date of birth is used for the application.';
  });

  const fileInputs = [
    ['passportPhoto', 'passport_photo'], ['birthCertificate', 'birth_certificate'],
    ['previousReport', 'previous_report'], ['transferCertificate', 'transfer_certificate'],
    ['otherDocument', 'other']
  ];
  async function documents() {
    const items = [], allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']);
    for (const [id, role] of fileInputs) {
      const file = byId(id).files?.[0];
      if (!file) continue;
      if (file.size > 2_000_000 || !allowed.has(file.type) || role === 'passport_photo' && !file.type.startsWith('image/')) {
        throw Error('Choose images or PDFs under 2 MB. The passport photograph must be an image.');
      }
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
        reader.onerror = () => reject(Error('Could not read a selected file. Choose it again.'));
        reader.readAsDataURL(file);
      });
      items.push({ role, contentType: file.type, data });
    }
    return items;
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!portal || !form.reportValidity()) return;
    if (navigator.onLine === false) { say('Connect to the internet before submitting. The application has not been sent.'); return; }
    const button = byId('submitApplication');
    button.disabled = true; say('Sending the application securely… Keep this page open.');
    try {
      const files = await documents();
      const payload = { code, optionCode: byId('classOption').value, requestId: requestId(), documents: files,
        application: {
          academicYear: portal.academicYear,
          child: { name: byId('childName').value.trim(), gender: byId('childGender').value, dob: byId('childDob').value,
            previousSchool: byId('previousSchool').value.trim(), previousClass: byId('previousClass').value.trim(),
            disabilityCategory: byId('disabilityCategory').value, supportDetails: byId('supportDetails').value.trim() },
          guardian: { name: byId('guardianName').value.trim(), relationship: byId('guardianRelationship').value,
            phone: byId('guardianPhone').value.trim(), alternativePhone: byId('alternativePhone').value.trim(),
            email: byId('guardianEmail').value.trim(), address: byId('guardianAddress').value.trim(),
            occupation: byId('guardianOccupation').value.trim() },
          declaration: { accepted: byId('declaration').checked, privacyVersion: portal.privacyVersion }
        }
      };
      const result = await call('submitPublicAdmission', payload);
      if (!result?.submitted || !result.reference) throw Error('The school did not confirm submission. Please retry using this form.');
      byId('applicationReference').textContent = result.reference;
      form.hidden = true;
      byId('confirmation').hidden = false;
      clearRequest();
      say('Application submitted. Keep the reference below.');
      byId('confirmation').scrollIntoView({ block: 'start', behavior: 'smooth' });
    } catch (error) {
      say(error?.message || 'Submission was not confirmed. Keep this page open, check your connection, and retry.');
    } finally { button.disabled = false; }
  });

  byId('anotherApplication').addEventListener('click', () => {
    form.reset(); byId('childAge').textContent = '';
    byId('confirmation').hidden = true; form.hidden = false;
    say('Start a separate application for the next child.');
    form.scrollIntoView({ block: 'start', behavior: 'smooth' });
  });

  load();
})();
