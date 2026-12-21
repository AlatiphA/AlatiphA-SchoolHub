'use strict';
(() => {
  const createButton = document.getElementById('createCompleteBackupBtn');
  const fileInput = document.getElementById('completeBackupFile');
  const status = document.getElementById('completeBackupStatus');
  const previewHost = document.getElementById('completeBackupPreview');
  if (!createButton || !fileInput || !status || !previewHost) return;
  let busy = false, review = null, source = null;
  const say = message => { status.textContent = message; };
  const fail = (stage, error) => {
    const code = String(error?.code || 'unknown');
    console.warn('School archive failed', { stage, code });
    if (code.includes('unauthenticated')) return say('Your sign-in expired. Sign in again, then retry the school archive.');
    if (code.includes('deadline-exceeded')) return say('The school archive timed out. No download started. Retry, or contact support if it happens again.');
    if (navigator.onLine === false || error?.name === 'AbortError') return say('The network interrupted the school archive. Reconnect and retry.');
    say(`${stage} failed: ${error?.message || String(error)}`);
  };
  const schoolReady = () => {
    if (!FIREBASE_ENABLED || isActiveGuest()) throw Error('Complete cloud backup needs a signed-in school. Guest trial users can export the core JSON backup above.');
    if (!isHeadTeacher() || !currentUid || !currentSchoolId || currentStatus !== 'active') throw Error('Sign in as the active Head Teacher of this school.');
    if (navigator.onLine === false || offlineAuthenticatedMode || !sessionReady || !sessionDataReady || cloudHydrationInProgress) throw Error('Connect and wait for your school data to finish loading.');
    if (pendingSyncCountForCurrentSchool() > 0) throw Error('Resolve pending school saves in Sync Center before creating or restoring a complete backup.');
    return { uid: currentUid, schoolId: currentSchoolId, generation: sessionGeneration };
  };
  const sameSession = owner => owner.uid === currentUid && owner.schoolId === currentSchoolId && owner.generation === sessionGeneration;
  const call = (name, data) => firebase.functions().httpsCallable(name, { timeout: 540000 })(data).then(result => result.data);
  async function download(owner, backupId) {
    const token = await firebase.auth().currentUser?.getIdToken();
    if (!token || !sameSession(owner)) throw Error('Your sign-in changed before the archive download.');
    const projectId = firebase.app().options.projectId;
    const endpoint = `https://us-central1-${projectId}.cloudfunctions.net/downloadCompleteSchoolBackup`;
    const query = new URLSearchParams({ schoolId: owner.schoolId, backupId });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    let response;
    try { response = await fetch(`${endpoint}?${query}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal }); }
    finally { clearTimeout(timeout); }
    if (!sameSession(owner)) throw Error('Your school session changed before the archive download.');
    if (response.status === 403) throw Error('Archive download was denied. Sign in to the same school and retry.');
    if (response.status === 404) throw Error('The saved archive could not be found. Create a new archive.');
    if (!response.ok) throw Error(`Archive download failed (HTTP ${response.status}). Retry when connected.`);
    say('Downloading archive…');
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = `schoolhub-${owner.schoolId}-${new Date().toISOString().slice(0, 10)}.json.gz`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  createButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true; createButton.disabled = true; previewHost.hidden = true; review = null;
    let stage = 'Checking eligibility';
    try {
      say('Checking eligibility…');
      const owner = schoolReady();
      stage = 'Collecting school records and files';
      say('Collecting school records and files. Keep this page open…');
      const result = await call('createCompleteSchoolBackup', { expectedSchoolId: owner.schoolId });
      if (!sameSession(owner)) throw Error('Your sign-in changed. The archive was saved, but it was not downloaded.');
      stage = 'Downloading archive';
      say(`Archive ready: ${result.documentCount} cloud records and ${result.fileCount} files. Downloading…`);
      await download(owner, result.backupId);
      say(`School archive downloaded: ${result.documentCount} records and ${result.fileCount} files. Store the file securely.`);
    } catch (error) { fail(stage, error); }
    finally { busy = false; createButton.disabled = false; }
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file || busy) return;
    busy = true; fileInput.disabled = true; previewHost.hidden = true; review = null;
    try {
      const owner = schoolReady();
      if (file.size > 96 * 1024 * 1024 || file.size < 20) throw Error('Choose a SchoolHub .json.gz archive smaller than 96 MB.');
      if (!/\.json\.gz$/i.test(file.name)) throw Error('Choose a SchoolHub .json.gz archive.');
      const uploadId = crypto.randomUUID();
      say('Uploading the selected archive privately for validation…');
      const path = `schools/${owner.schoolId}/backup-uploads/${owner.uid}_${uploadId}.json.gz`;
      await firebase.storage().ref(path).put(file, { contentType: 'application/gzip' });
      if (!sameSession(owner)) throw Error('Your sign-in changed. Reopen this school and choose the file again.');
      source = { uploadId };
      say('Checking the archive and comparing it with current cloud records…');
      review = await call('previewCompleteSchoolRestore', { expectedSchoolId: owner.schoolId, uploadId });
      if (!sameSession(owner)) throw Error('Your sign-in changed. Reopen this school and choose the file again.');
      previewHost.hidden = false;
      previewHost.replaceChildren();
      const heading = document.createElement('h4'); heading.textContent = 'Restore preview'; previewHost.append(heading);
      const summary = document.createElement('p');
      summary.textContent = `Archive from ${new Date(review.exportedAt).toLocaleString()}: ${review.documentCount} records, ${review.fileCount} files. Missing: ${review.missing} records, ${review.missingFiles} files and ${review.missingProfileFields?.length || 0} Setup fields. Existing differences left untouched: ${review.different}. Deliberate deletions left untouched: ${review.blocked}.`;
      previewHost.append(summary);
      if (review.examples?.different?.length) { const note = document.createElement('p'); note.textContent = 'Examples to review separately: ' + review.examples.different.join(', '); previewHost.append(note); }
      const button = document.createElement('button'); button.type = 'button'; button.className = 'btn-primary'; button.textContent = 'Restore missing records and files';
      button.disabled = !review.missing && !review.missingFiles && !review.missingProfileFields?.length;
      previewHost.append(button);
      button.addEventListener('click', async () => {
        if (busy) return;
        let current;
        try { current = schoolReady(); } catch (error) { fail('Restore eligibility check', error); return; }
        if (!sameSession(owner) || !confirm(`Restore ${review.missing} missing cloud records and ${review.missingFiles} missing files for this school? Existing records and files will not be replaced.`)) return;
        busy = true; button.disabled = true;
        try {
          say('Restoring missing school data. Keep this page open…');
          const result = await call('restoreMissingSchoolRecords', { expectedSchoolId: owner.schoolId, confirmSchoolId: owner.schoolId, ...source, archiveHash: review.archiveHash, liveFingerprint: review.liveFingerprint });
          say(`Restore completed: ${result.recordsRestored} records, ${result.filesRestored} files and ${result.profileFieldsRestored} Setup fields added. ${result.differentLeftUntouched} differing records were left untouched. Reload SchoolHub to refresh your local view.`);
          previewHost.hidden = true;
          review = null;
        } catch (error) { fail('Restore', error); button.disabled = false; }
        finally { busy = false; }
      });
      say('Review the comparison below before restoring missing data.');
    } catch (error) { fail('Archive preview', error); }
    finally { busy = false; fileInput.disabled = false; fileInput.value = ''; }
  });
})();
