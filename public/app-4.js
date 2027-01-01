// AlatiphA SchoolHub — app-4.js
// v40 sync-safety patch: non-destructive hydration, dirty-record upserts, explicit cloud-confirmed deletes.
const APP_VERSION = '40.1.300';
const STUDENT_RESULTS_PAGE_SIZE = 50;
let studentListVisibleCount = STUDENT_RESULTS_PAGE_SIZE;
let studentDetailsTableVisibleCount = STUDENT_RESULTS_PAGE_SIZE;
let studentTableVisible = true;
const STAFF_RESULTS_PAGE_SIZE = 50;
let staffListVisibleCount = STAFF_RESULTS_PAGE_SIZE;
let staffTableVisibleCount = STAFF_RESULTS_PAGE_SIZE;
let staffTableVisible = true;
const REPORT_RESULTS_PAGE_SIZE = 40;
let reportListVisibleCount = REPORT_RESULTS_PAGE_SIZE;
let reportQueueVisibleCount = 30;
let reportListFocusId = '';
const screenRenderSamples = new Map();
function recordScreenRender(name, started, rows) {
  if (!started || typeof performance === 'undefined') return;
  const samples = screenRenderSamples.get(name) || [];
  samples.push({ ms: Math.round(performance.now() - started), rows });
  if (samples.length > 30) samples.shift();
  screenRenderSamples.set(name, samples);
}
function screenRenderSummary() {
  if (!screenRenderSamples.size) return 'Open Students, Staff, Reports or Stores, then run diagnostics to measure this device.';
  return [...screenRenderSamples].map(([name, samples]) => {
    const times = samples.map(sample => sample.ms).sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * .95) - 1];
    const latest = samples[samples.length - 1];
    return `${name}: ${latest.ms} ms for ${latest.rows} rows; slowest recent ${p95} ms (${samples.length} sample${samples.length === 1 ? '' : 's'})`;
  }).join(' · ');
}
window.SchoolHubUpdates?.init(APP_VERSION);

/* ---------- storage helpers ---------- */
const SYNC_OUTBOX_KEY = 'arc_sync_outbox_v1';
const VERIFIED_SESSION_PREFIX = 'arc_verified_session_v1__';
const syncDirtyKeys = new Map();
const syncPendingSince = new Map();
const syncErrors = new Map();
const syncBaseValues = new Map();
const syncCorrectionReasons = new Map();
const attendanceCloudProof = new Map();
let attendanceCloudProofScope = '';
const SYNC_JOURNAL_KEY = 'arc_sync_journal_v2';
const SCHOOLHUB_BACKGROUND_SYNC_TAG = 'schoolhub-pending-sync-v1';
const SCHOOLHUB_SW_UPDATE_READY_KEY = 'schoolhub_sw_update_ready_v1';
const SCHOOLHUB_SW_ERROR_KEY = 'schoolhub_sw_error_v1';
const SCHOOLHUB_SW_LAST_CHECK_KEY = 'schoolhub_sw_last_check_v1';
const SCHOOLHUB_SW_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
let schoolHubServiceWorkerRegistration = null;
let schoolHubServiceWorkerUpdateTimer = null;
let schoolHubServiceWorkerHadController = false;
function recoverSyncJournal() {
  const raw = localStorage.getItem(SYNC_JOURNAL_KEY);
  if (!raw) return;
  const item = JSON.parse(raw);
  localStorage.setItem(SYNC_OUTBOX_KEY, item.outbox);
  localStorage.setItem(item.key, item.payload);
  localStorage.removeItem(SYNC_JOURNAL_KEY);
  syncDirtyKeys.clear(); syncPendingSince.clear(); syncBaseValues.clear(); syncCorrectionReasons.clear(); loadPersistentSyncOutbox();
}
try { recoverSyncJournal(); } catch (error) {
  console.error('Pending save recovery is blocked; the saved journal has been retained.', error);
}
let offlineAuthenticatedMode = false;
let offlineReconnectInProgress = false;
let reconnectTask = null;

function loadPersistentSyncOutbox() {
  try {
    const stored = JSON.parse(localStorage.getItem(SYNC_OUTBOX_KEY) || '{}');
    const parsed = stored.version === 2 ? stored.dirty : stored;
    Object.entries(stored.bases || {}).forEach(([key, value]) => syncBaseValues.set(key, value));
    Object.entries(stored.correctionReasons || {}).forEach(([key, value]) => {
      if(value&&typeof value==='object'&&!Array.isArray(value))syncCorrectionReasons.set(key,value);
    });
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    Object.keys(parsed).forEach(rawKey => {
      const ids = Array.isArray(parsed[rawKey]) ? parsed[rawKey].map(String).filter(Boolean) : [];
      if (ids.length) {
        syncDirtyKeys.set(rawKey, new Set(ids));
        const saved = stored.since?.[rawKey] || {};
        const times = Object.create(null);
        ids.forEach(id => { const time = Number(saved[id]); if (Number.isFinite(time) && time > 0 && time <= Date.now()) times[id] = time; });
        if (Object.keys(times).length) syncPendingSince.set(rawKey, times);
      }
    });
  } catch (e) {
    console.warn('Could not restore pending sync queue:', e);
  }
}

function syncOutboxJson() {
  const dirty = {}, since = {};
  syncDirtyKeys.forEach((ids, key) => {
    if (!ids.size) return;
    dirty[key] = Array.from(ids);
    const times = syncPendingSince.get(key) || {};
    const recorded = Object.fromEntries([...ids].filter(id => Number.isFinite(times[id])).map(id => [id, times[id]]));
    if (Object.keys(recorded).length) since[key] = recorded;
  });
  return JSON.stringify({version:2, dirty, bases:Object.fromEntries(syncBaseValues), since, correctionReasons:Object.fromEntries(syncCorrectionReasons)});
}
function persistSyncOutbox() {
  localStorage.setItem(SYNC_OUTBOX_KEY, syncOutboxJson());
}

function attendanceCorrectionReason(rawKey, id) {
  return String(syncCorrectionReasons.get(rawKey)?.[String(id)] || '');
}
function setAttendanceCorrectionReason(rawKey, id, reason) {
  const reasons=syncCorrectionReasons.get(rawKey)||{};
  if(reason)reasons[String(id)]=reason;
  else delete reasons[String(id)];
  if(Object.keys(reasons).length)syncCorrectionReasons.set(rawKey,reasons);
  else syncCorrectionReasons.delete(rawKey);
}

loadPersistentSyncOutbox();

function hasPendingPrimarySync() {
  // Pending data from another school must not keep this session retrying forever.
  if (typeof syncableFields === 'function') {
    if (!currentUid || !currentSchoolId) return false;
    return syncableFields().some(field => syncDirtyKeys.get(field.key)?.size);
  }
  for (const ids of syncDirtyKeys.values()) if (ids && ids.size) return true;
  return false;
}

function hasPendingFeeSync() {
  try {
    if (!currentUid || !currentSchoolId) return false;
    const activeQueueKey = 'schoolhub_fee_queue_' + currentSchoolId + '_' + currentUid;
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key !== activeQueueKey) continue;
      const queue = JSON.parse(localStorage.getItem(key) || '[]');
      if (Array.isArray(queue) && queue.some(item => item && !item.error)) return true;
    }
  } catch (error) {
    console.warn('Could not inspect the pending fee queue:', error);
  }
  return false;
}

function hasPendingSchoolHubSync() {
  return hasPendingPrimarySync() || hasPendingFeeSync() || (typeof hasPendingOperationsSync === 'function' && hasPendingOperationsSync());
}

async function requestSchoolHubBackgroundSync(reason = 'pending-write') {
  if (!('serviceWorker' in navigator) || !hasPendingSchoolHubSync() || !currentUid || !currentSchoolId || currentStatus !== 'active') return false;
  try {
    if (typeof stagePendingWorkerSync === 'function') {
      try { await stagePendingWorkerSync(); }
      catch (error) { console.warn('Worker storage is unavailable; local saves remain queued:', error); }
    }
    if (!hasPendingSchoolHubSync()) return false;
    const registration = schoolHubServiceWorkerRegistration || await navigator.serviceWorker.ready;
    schoolHubServiceWorkerRegistration = registration;
    if (!registration || !registration.sync || typeof registration.sync.register !== 'function') return false;
    await registration.sync.register(SCHOOLHUB_BACKGROUND_SYNC_TAG);
    return true;
  } catch (error) {
    // Background Sync is an enhancement only. The durable outbox and the
    // existing online/reopen recovery remain authoritative fallbacks.
    console.warn(`Background sync registration failed (${reason}):`, error);
    return false;
  }
}
if (typeof window !== 'undefined') window.requestSchoolHubBackgroundSync = requestSchoolHubBackgroundSync;

function stableSyncJson(value) {
  try { return JSON.stringify(value); } catch (e) { return String(value); }
}

function markSyncDirty(rawKey, oldValue, newValue, deferPersist) {
  // Automatic synchronization is UPSERT-ONLY. A missing local record is never
  // interpreted as a cloud delete. Explicit Delete/Clear handlers are the only
  // code paths allowed to delete Firestore documents.
  const dirty = syncDirtyKeys.get(rawKey) || new Set();
  const previousIds = new Set(dirty);

  if (Array.isArray(newValue)) {
    const oldById = new Map((Array.isArray(oldValue) ? oldValue : [])
      .filter(item => item && item.id != null)
      .map(item => [String(item.id), item]));
    newValue.forEach(item => {
      if (!item || item.id == null) return;
      const id = String(item.id);
      if (!oldById.has(id) || stableSyncJson(oldById.get(id)) !== stableSyncJson(item)) dirty.add(id);
    });
  } else if (newValue && typeof newValue === 'object') {
    const oldObj = oldValue && typeof oldValue === 'object' && !Array.isArray(oldValue) ? oldValue : {};
    Object.keys(newValue).forEach(key => {
      if (!(key in oldObj) || stableSyncJson(oldObj[key]) !== stableSyncJson(newValue[key])) dirty.add(String(key));
    });
    // Deliberately do not mark keys that disappeared locally. Deletion must be
    // explicit and cloud-confirmed, never inferred from an incomplete cache.
  } else if (stableSyncJson(oldValue) !== stableSyncJson(newValue)) {
    dirty.add('__value__');
  }

  if (dirty.size) syncDirtyKeys.set(rawKey, dirty);
  const times = syncPendingSince.get(rawKey) || Object.create(null);
  dirty.forEach(id => { if (!previousIds.has(id)) times[id] = Date.now(); });
  if (Object.keys(times).length) syncPendingSince.set(rawKey, times);
  const bases = syncBaseValues.get(rawKey) || {};
  dirty.forEach(id => {
    if (!Object.prototype.hasOwnProperty.call(bases, id)) {
      const previous = Array.isArray(oldValue) ? oldValue.find(item => item && String(item.id) === id) : oldValue && oldValue[id];
      bases[id] = previous === undefined ? null : JSON.parse(JSON.stringify(previous));
    }
  });
  syncBaseValues.set(rawKey, bases);
  if (!deferPersist) persistSyncOutbox();
}

function clearSyncDirty(rawKey, ids) {
  const dirty = syncDirtyKeys.get(rawKey);
  if (!dirty) return;
  (ids || []).forEach(id => { dirty.delete(String(id)); const bases=syncBaseValues.get(rawKey); if(bases) delete bases[String(id)]; setAttendanceCorrectionReason(rawKey,id,''); });
  const times = syncPendingSince.get(rawKey);
  if (times) { (ids || []).forEach(id => delete times[String(id)]); if (!Object.keys(times).length) syncPendingSince.delete(rawKey); }
  if (!dirty.size) syncDirtyKeys.delete(rawKey);
  persistSyncOutbox();
  updateOfflineModeBanner();
  if (rawKey === KEYS.attendance || rawKey === KEYS.teacherAttendance) refreshAttendanceSummaryIfVisible();
}

const DB = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      const v = JSON.parse(raw);
      if (v === null || v === undefined) return fallback;
      return restoreLocalImagesForDbKey(key, v);
    } catch (e) { return fallback; }
  },
  set(key, val, options) {
    const clean = stripImagesForLocalStorage(key, val);
    const payload = JSON.stringify(clean);
    const outbound = !(options && options.skipCloudSync);
    try {
      recoverSyncJournal();
      // A malformed saved collection is recovery evidence, not an empty
      // collection. Never replace its original bytes with a later write.
      const previousRaw = localStorage.getItem(key);
      let oldClean = null;
      if (previousRaw !== null) {
        try { oldClean = JSON.parse(previousRaw); }
        catch (_) { throw new Error('Saved local data is unreadable. Keep this device and its browser storage for recovery.'); }
      }
      if (outbound) {
        markSyncDirty(key, oldClean, clean, true);
        // One durable intent contains both the value and queue; replay after interruption.
        localStorage.setItem(SYNC_JOURNAL_KEY, JSON.stringify({key,payload,outbox:syncOutboxJson()}));
        persistSyncOutbox();
      }
      localStorage.setItem(key, payload);
      if (outbound) localStorage.removeItem(SYNC_JOURNAL_KEY);
    } catch (e) {
      // setItem is atomic on failure: keep the previous saved value intact.
      console.error('Could not save local data:', key, e);
      if (typeof alert === 'function') alert('This save could not be completed on this device. Keep this page open and export a backup before freeing browser storage. Your previous saved data and any recovery journal have been retained.');
      throw e;
    }
    // Cloud hydration/recovery writes never become outbound edits. Normal
    // local edits record only the records that actually changed.
    if (!(options && options.skipCloudSync)) {
      if (typeof scheduleCloudPush === 'function') scheduleCloudPush(key);
      requestSchoolHubBackgroundSync('local-write');
      updateOfflineModeBanner();
    }
  }
};

// currentUid identifies who's signed in (for reading their own users/{uid}
// doc). currentSchoolId is the actual data-namespacing boundary now:
// every teacher who belongs to the same school shares the same local
// cache, since it mirrors that school's one shared Firestore document.
// currentRole/currentStatus gate what a signed-in person can do once
// they're an active member of a school.
let currentUid = null;
let currentSchoolId = null;
let currentRole = null;   // 'headteacher' | 'teacher'
let currentStatus = null; // 'active' | 'pending'
let currentAssignedClassIds = [];
let currentAssignedSubjectIds = [];
let currentUserData = null;
let pendingStaffImport = null;

// Session isolation: every authentication transition receives a new token.
// Any asynchronous work started by a previous user must stop using its data
// once the token changes. This prevents stale Firestore responses from
// repainting or overwriting the next user's workspace.
let sessionGeneration = 0;
let sessionReady = false;
let sessionDataReady = false; // Core school data has finished loading for this session.
let cloudHydrationInProgress = false; // Suppresses cloud pushes caused by Firestore-to-local writes.
let cloudHydrationStatusError = ''; // Last core cloud-load error shown by the sync badge.
const CORE_HYDRATION_SOFT_WARNING_MS = 6000;
const CORE_HYDRATION_HARD_DEADLINE_MS = 15000;
const SESSION_VERIFICATION_TIMEOUT_MS = 8000;
let manualSignOutInProgress = false; // Prevent Firebase auth transitions from re-blocking the login form during logout.
let reconnectRetryAt = 0;
let reconnectRetryDelayMs = 30000;

function ns(base) { return currentSchoolId ? `${base}__${currentSchoolId}${currentRole === 'teacher' ? '__user_' + currentUid : ''}` : base; }

function isCurrentSession(token, uid, schoolId) {
  return token === sessionGeneration
    && currentUid === uid
    && (schoolId == null || currentSchoolId === schoolId);
}

function verifiedSessionKey(uidValue) {
  return VERIFIED_SESSION_PREFIX + String(uidValue || '');
}

function saveVerifiedLocalSession(user, data) {
  if (data?.status === 'active' && user?.uid === currentUid && data.schoolId === currentSchoolId) {
    revalidateAndSyncAfterReconnect.verifiedContext = {generation:sessionGeneration,uid:currentUid,school:currentSchoolId,at:Date.now()};
  }
  if (!user || !user.uid || !data || data.status !== 'active' || !data.schoolId) return;
  const safe = {
    uid: String(user.uid),
    schoolId: String(data.schoolId),
    role: String(data.role || ''),
    status: 'active',
    assignedClassIds: Array.isArray(data.assignedClassIds) ? data.assignedClassIds.map(String) : [],
    assignedSubjectIds: Array.isArray(data.assignedSubjectIds) ? data.assignedSubjectIds.map(String) : [],
    formClassIds: Array.isArray(data.formClassIds) ? data.formClassIds.map(String) : [],
    email: String(data.email || user.email || ''),
    displayName: String(data.displayName || user.displayName || ''),
    verifiedAt: Date.now()
  };
  try { localStorage.setItem(verifiedSessionKey(user.uid), JSON.stringify(safe)); }
  catch (e) { console.warn('Could not cache verified session:', e); }
}

function inspectVerifiedLocalSession(user) {
  const checkedAt = Date.now();
  const result = (reason, parsed) => ({ reason, checkedAt,
    verifiedAt: Number.isFinite(parsed?.verifiedAt) ? parsed.verifiedAt : null,
    cached: reason === 'ready' ? parsed : null });
  if (!user || !user.uid) return result('no-login');
  let raw;
  try { raw = localStorage.getItem(verifiedSessionKey(user.uid)); }
  catch (_) { return result('storage-unreadable'); }
  if (!raw) return result('missing');
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (_) { return result('invalid-data'); }
  if (!parsed) return result('missing');
  if (!Number.isFinite(parsed.verifiedAt)) return result('invalid-time');
  if (checkedAt - parsed.verifiedAt > 24 * 60 * 60 * 1000) return result('expired', parsed);
  if (parsed.verifiedAt > checkedAt) return result('clock-mismatch', parsed);
  if (parsed.uid !== String(user.uid)) return result('identity-mismatch', parsed);
  if (parsed.status !== 'active') return result('inactive', parsed);
  if (!parsed.schoolId) return result('missing-school', parsed);
  if (!['headteacher','teacher'].includes(parsed.role)) return result('invalid-role', parsed);
  return result('ready', parsed);
}
function loadVerifiedLocalSession(user) { return inspectVerifiedLocalSession(user).cached; }

const STARTUP_FAILURE_DIAGNOSTIC_KEY = 'arc_startup_failure_diagnostic_v1';
let lastStartupFailureDiagnostic = null;
const STARTUP_CACHE_REASONS = {
  'no-login':'No saved login was available',
  'storage-unreadable':'Browser storage could not be read',
  'missing':'The saved offline school-access check was missing',
  'invalid-data':'The saved offline school-access check could not be decoded',
  'invalid-time':'The saved check had no valid verification time',
  'expired':'The saved school-access check was older than 24 hours',
  'clock-mismatch':'The device clock was earlier than the saved verification time',
  'identity-mismatch':'The saved check did not match the signed-in account',
  'inactive':'The saved school access was not active',
  'missing-school':'The saved check had no school',
  'invalid-role':'The saved check had no supported school role',
  'ready':'The saved school-access check was eligible'
};
function captureStartupFailure(user) {
  const check = inspectVerifiedLocalSession(user);
  // Capture only reason and timing: never identity, school, credentials or records.
  const diagnostic = { version:1, reason:check.reason, at:check.checkedAt,
    verifiedAt:check.verifiedAt, browserReportedOnline:navigator.onLine !== false };
  lastStartupFailureDiagnostic = diagnostic;
  try { localStorage.setItem(STARTUP_FAILURE_DIAGNOSTIC_KEY, JSON.stringify(diagnostic)); }
  catch (_) {} // The in-memory result and visible error still work when storage fails.
  return startupFailureDiagnosticText(diagnostic);
}
function startupFailureDiagnosticText(diagnostic) {
  if (!diagnostic || diagnostic.version !== 1 || !Object.hasOwn(STARTUP_CACHE_REASONS, diagnostic.reason) || !Number.isFinite(diagnostic.at)) return '';
  const age = Number.isFinite(diagnostic.verifiedAt)
    ? ` Saved check age at failure: ${Math.round((diagnostic.at-diagnostic.verifiedAt)/60000)} minutes.` : '';
  return `Offline startup diagnostic: ${STARTUP_CACHE_REASONS[diagnostic.reason]}. Captured ${new Date(diagnostic.at).toLocaleString()}.${age}`;
}
function readStartupFailureDiagnostic() {
  let saved = lastStartupFailureDiagnostic;
  try { saved = JSON.parse(localStorage.getItem(STARTUP_FAILURE_DIAGNOSTIC_KEY) || 'null') || saved; }
  catch (_) {}
  return startupFailureDiagnosticText(saved);
}

function clearVerifiedLocalSession(uidValue) {
  if (!uidValue) return;
  try { localStorage.removeItem(verifiedSessionKey(uidValue)); } catch (e) {}
}

function isLikelyOfflineError(error) {
  const code = String(error && error.code || '').toLowerCase();
  const message = String(error && error.message || error || '').toLowerCase();
  return navigator.onLine === false ||
    code.includes('unavailable') ||
    code.includes('network-request-failed') ||
    code.includes('deadline-exceeded') ||
    code.includes('hydration-timeout') ||
    message.includes('failed to get document because the client is offline') ||
    message.includes('timed out') ||
    message.includes('exceeded') ||
    message.includes('network') ||
    message.includes('offline');
}

function deferReconnectAfterFailure(error) {
  if (!isLikelyOfflineError(error)) return;
  reconnectRetryAt = Date.now() + reconnectRetryDelayMs;
  // A foreground PWA may never receive another online event after radio access
  // returns. Keep retries bounded so an earlier offline failure cannot leave
  // the saved workspace showing Offline for minutes until a manual refresh.
  reconnectRetryDelayMs = Math.min(reconnectRetryDelayMs * 2, 30000);
}

async function routeSchoolHubOwnerAfterSignIn(user, token) {
  if (!user?.emailVerified || typeof user.getIdTokenResult !== 'function') return false;
  let timer;
  const result = await Promise.race([
    user.getIdTokenResult(),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Could not confirm your account role. Connect and sign in again.')), 3000); })
  ]).finally(() => clearTimeout(timer));
  if (!isCurrentSession(token, user.uid, null) || firebase.auth().currentUser?.uid !== user.uid) return false;
  if (result?.claims?.schoolhubOwner !== true || result.claims.email_verified !== true) return false;
  // Only the signed-in account's Firebase-issued claim selects administration.
  // Owner endpoints still enforce permissions on the server.
  window.location.replace(new URL('./messaging.html', window.location.href).href);
  return true;
}
async function resolveSchoolHubStartup(user, token) {
  // A locally saved session is usable only when it matches the Firebase user,
  // an active school role, and a recent successful server verification. Open
  // that verified workspace before asking the network to inspect owner claims.
  const cached = loadVerifiedLocalSession(user);
  if (cached) {
    routeSchoolHubOwnerAfterSignIn(user, token).catch(error => console.warn('Owner access check will retry when connected:', error));
    return { cached };
  }
  if (await routeSchoolHubOwnerAfterSignIn(user, token)) return { ownerAdministration: true };
  if (!isCurrentSession(token, user.uid, null)) return { cancelled: true };
  return schoolAccountForStartup(user);
}

async function schoolAccountForStartup(user) {
  const cached = loadVerifiedLocalSession(user);
  // Open the matching, unexpired verified cache without waiting for a network
  // round trip. Uploads remain blocked until background account verification.
  if (cached) return { cached };
  const snapshot = await withSessionVerificationDeadline(
    firebase.firestore().collection('users').doc(user.uid).get({source:'server'})
  );
  return { snapshot };
}

function verifyCachedStartupInBackground(token, userId, schoolId) {
  // Give the cached screen a chance to appear before starting network recovery.
  setTimeout(() => {
    if (navigator.onLine === false || !isCurrentSession(token, userId, schoolId) || !sessionReady) return;
    runSchoolHubBackgroundSync('cached-startup').catch(error => console.warn('Saved session remains available; verification will retry:', error));
  }, 0);
}

function pendingFeeSyncState() {
  if (!currentUid || !currentSchoolId) return {count:0,error:''};
  try {
    const raw = localStorage.getItem('schoolhub_fee_queue_' + currentSchoolId + '_' + currentUid);
    if (!raw) return {count:0,error:''};
    const queue = JSON.parse(raw);
    if (!Array.isArray(queue)) throw new Error('Invalid saved fee queue.');
    return {count:queue.length,error:String(queue.find(item => item && item.error)?.error || '')};
  } catch (_) { return {count:1,error:'The saved fee queue needs recovery. Keep browser data intact.'}; }
}

function pendingSyncCountForCurrentSchool() {
  if (!currentSchoolId) return 0;
  let count = 0;
  try {
    syncableFields().forEach(field => { count += dirtyIdsFor(field.key).length; });
  } catch (e) {}
  if (currentUid && typeof operationsPendingCount === 'function') count += operationsPendingCount();
  if (typeof pendingFeeSyncState === 'function') count += pendingFeeSyncState().count;
  return count;
}

function updateOfflineModeBanner(message) {
  const banner = document.getElementById('offlineModeBanner');
  if (!banner) return;
  const checking = offlineReconnectInProgress && navigator.onLine !== false;
  const reconnecting = checking && performReconnectRecovery.startedOffline === true;
  const waiting = navigator.onLine !== false && offlineAuthenticatedMode && !checking;
  const offline = navigator.onLine === false || (offlineAuthenticatedMode && !checking);
  const pending = pendingSyncCountForCurrentSchool();
  const writeFailed = pending > 0 && (syncableFields().some(field => syncErrors.has(field.key)) || (typeof operationsHasErrors === 'function' && operationsHasErrors()) || (typeof pendingFeeSyncState === 'function' && !!pendingFeeSyncState().error));
  const reviewRequired = pending > 0 && syncableFields().some(field => {
    const failure = syncErrors.get(field.key);
    const code = String(failure && failure.code || '').split('/').pop().toLowerCase();
    return ['settings','grades','attendance','teacherAttendance','remarks'].includes(field.field) && dirtyIdsFor(field.key).length > 0 && (code === 'aborted' || code === 'conflict');
  });
  const hydrationErrorText = typeof cloudHydrationStatusError === 'string' ? cloudHydrationStatusError : '';
  const hydrationFailed = !!hydrationErrorText;
  const failed = writeFailed || hydrationFailed;
  const recovering = navigator.onLine !== false && (checking || waiting) && sessionDataReady;
  const context = JSON.stringify([typeof sessionGeneration === 'undefined' ? null : sessionGeneration,typeof currentUid === 'undefined' ? null : currentUid,currentSchoolId]);
  let recovery = updateOfflineModeBanner.recovery;
  if (!recovering || recovery?.context !== context) {
    if (recovery?.timer) clearTimeout(recovery.timer);
    updateOfflineModeBanner.recovery = recovery = recovering ? {context,since:Date.now(),timer:null} : null;
  }
  if (recovery && !recovery.timer && Date.now()-recovery.since < 30000) {
    recovery.timer=setTimeout(()=>{recovery.timer=null;if(updateOfflineModeBanner.recovery===recovery)updateOfflineModeBanner();},30000-(Date.now()-recovery.since));
  }
  const prolonged = !!recovery && Date.now()-recovery.since >= 30000;
  const quietRecovery = recovering && !pending && !failed && !prolonged;
  const statusButton = document.getElementById('syncStatusBtn');
  if (statusButton) {
    statusButton.classList.toggle('hidden', !currentSchoolId || currentStatus !== 'active');
    statusButton.dataset.state = failed ? 'error' : quietRecovery ? 'saved' : waiting ? 'pending' : offline ? 'offline' : checking || pending ? 'pending' : 'saved';
    statusButton.textContent = navigator.onLine === false ? (pending ? pending + ' pending' : 'Offline')
      : failed ? (hydrationFailed ? 'Sync issue' : pending + ' unsynced')
      : quietRecovery ? 'Saved on device'
      : waiting ? 'Waiting to reconnect' : offline ? (pending ? pending + ' pending' : 'Offline')
      : checking || !sessionDataReady ? 'Checking…'
      : pending ? pending + ' syncing' : 'Up to date';
    statusButton.title = failed ? 'Synchronization needs attention. Changes remain saved on this device. Open Sync Center.'
      : quietRecovery ? 'Saved data is available. A routine connection check is running in the background; cloud access will resume after verification. Open Sync Center.'
      : waiting ? 'SchoolHub is retrying account and cloud verification while open. Changes remain saved on this device. Open Sync Center.'
      : checking ? 'Checking your account and safely syncing saved changes. Open Sync Center.'
      : pending ? pending + ' record change(s) saved on this device and waiting for cloud confirmation. Open Sync Center.'
      : offline ? 'Offline. No pending record changes. Open Sync Center.' : 'No pending record changes on this device. Open Sync Center.';
    const automatic=typeof window==='undefined'?null:window.SchoolHubAutomaticSync?.status?.({failed,writeFailed,hydrationFailed,reviewRequired,pending,offline:navigator.onLine===false,checking,waiting,reconnecting,quietRecovery,loading:!sessionReady||!sessionDataReady||cloudHydrationInProgress});
    if(automatic){
      statusButton.textContent=automatic.label;statusButton.dataset.state=automatic.state;statusButton.title=automatic.detail+' Open Sync Center.';
      const detail=document.getElementById('automaticSyncDetail');
      if(detail&&detail.textContent!==automatic.detail)detail.textContent=automatic.detail;
      const state=document.getElementById('syncAutoState');
      if(state){state.textContent=automatic.label;state.dataset.state=automatic.state;}
      const next=document.getElementById('syncAutoNext');
      const snapshot=window.SchoolHubAutomaticSync?.snapshot?.();
      if(next&&snapshot){
        const last=snapshot.lastChecked?'Last confirmed screen refresh: '+new Date(snapshot.lastChecked).toLocaleString()+'. ':'No screen refresh confirmed in this session. ';
        const wait=Math.max(0,Math.ceil((snapshot.nextAt-Date.now())/1000));
        const upcoming=!snapshot.online?'Screen refresh resumes after connection and account verification.'
          :!snapshot.visible?'Screen refresh resumes when this tab is visible.'
          :snapshot.editing?'Screen refresh pauses while you edit or keep a dialog open.'
          :snapshot.busy?'Checking school data now…'
          :snapshot.nextAt?'Next screen refresh in about '+wait+' second'+(wait===1?'':'s')+'.'
          :'Waiting for the first screen refresh.';
        next.textContent=last+upcoming+' Saved uploads are tracked separately under Pending school data.';
      }
    }
    statusButton.setAttribute('aria-label', statusButton.textContent + '. ' + statusButton.title);
  }
  banner.classList.toggle('hidden', quietRecovery || (!offline && !pending && !reconnecting && !prolonged && !failed));
  banner.classList.toggle('is-reconnecting', reconnecting && !quietRecovery);
  const title = banner.querySelector('.offline-mode-title');
  const detail = banner.querySelector('.offline-mode-detail');
  if (failed) {
    if (title) title.textContent = reviewRequired ? 'Awaiting conflict review' : 'Sync needs attention';
    if (detail) detail.textContent = reviewRequired
      ? 'Your edit remains saved on this device. Open Profile → Sync Center → Review conflicting edits and compare the device and cloud values.'
      : hydrationErrorText || 'Your changes remain saved on this device. Open Profile → Sync Center → Pending school data to see the item and error. Keep browser data intact.';
  } else if (checking) {
    if (title) title.textContent = reconnecting ? 'Reconnecting…' : 'Checking saved changes…';
    if (detail) detail.textContent = message || 'Checking your account and safely syncing pending changes.';
  } else if (waiting) {
    if (title) title.textContent = 'Waiting to reconnect';
    if (detail) detail.textContent = message || (pending
      ? `${pending} pending change${pending === 1 ? '' : 's'} saved on this device. Rechecking the connection and your account while open.`
      : 'A network connection is detected. SchoolHub is rechecking its cloud connection and your account while open.');
  } else if (offline) {
    if (title) title.textContent = 'Offline Mode';
    if (detail) detail.textContent = message || (pending
      ? `${pending} pending change${pending === 1 ? '' : 's'} saved on this device. They will sync after your account is reverified online.`
      : 'SchoolHub is using the verified data saved on this device. Cloud features will resume when internet returns.');
  } else {
    const failed = syncableFields().some(field => syncErrors.has(field.key)) || (typeof operationsHasErrors === 'function' && operationsHasErrors()) || (typeof pendingFeeSyncState === 'function' && !!pendingFeeSyncState().error);
    if (title) title.textContent = failed ? 'Could not sync' : 'Saving to cloud…';
    if (detail) detail.textContent = message || (failed
      ? 'Changes are saved on this device. Open Profile → Sync Center to retry.'
      : `${pending} change${pending === 1 ? '' : 's'} saved on this device. Syncing automatically.`);
  }
}

function startCachedAuthenticatedSession(user, cached) {
  if (!user || !cached) return false;
  currentUid = user.uid;
  currentSchoolId = cached.schoolId;
  currentRole = cached.role;
  if (currentRole === 'teacher') redactCachedStaff();
  currentStatus = 'active';
  currentAssignedClassIds = Array.isArray(cached.assignedClassIds) ? cached.assignedClassIds.slice() : [];
  currentAssignedSubjectIds = Array.isArray(cached.assignedSubjectIds) ? cached.assignedSubjectIds.slice() : [];
  currentUserData = Object.assign({}, cached);
  sessionReady = true;
  sessionDataReady = true;
  cloudHydrationInProgress = false;
  offlineAuthenticatedMode = true;
  localStorage.removeItem(GUEST_MODE_KEY);
  hideSyncingMessage(); hideAuthGate(); hideSchoolChoiceGate(); hidePendingGate(); hideDisabledGate();
  initLockScreen();
  ensureDefaults();
  loadSettingsForm();
  refreshProfileMenu();
  proceedToApp();
  requestSchoolHubBackgroundSync('cached-session-restored');
  updateOfflineModeBanner();
  return true;
}

function resetWorkspaceState() {
  if(typeof clearCreatedTeacherCredentials==='function')clearCreatedTeacherCredentials();
  if(typeof optimizeReportImage==='function')optimizeReportImage.cache=null;
  if (typeof stopLiveClassSync === 'function') stopLiveClassSync();
  if (typeof stopLiveStudentSync === 'function') stopLiveStudentSync();
  if (typeof stopLiveGradeSync === 'function') stopLiveGradeSync();
  if (typeof stopLiveAttendanceSync === 'function') stopLiveAttendanceSync();
  syncErrors.clear();
  document.getElementById('preparedReportDialog')?.remove();
  if (preparedReportUrl) { URL.revokeObjectURL(preparedReportUrl); preparedReportUrl = null; }
  const recoveryPreview = document.getElementById('staffRecoveryPreview');
  if (recoveryPreview) { recoveryPreview.innerHTML = ''; recoveryPreview.classList.add('hidden'); }
  pendingStaffImport = null;
  const preview = document.getElementById('staffImportPreview');
  if (preview) { preview.innerHTML = ''; preview.classList.add('hidden'); }
  const staffSearch = document.getElementById('staffSearch');
  if (staffSearch) staffSearch.value = '';
  const staffCount = document.getElementById('staffTableCount');
  if (staffCount) staffCount.textContent = '';
  const staffDetails = document.getElementById('staffDetailsContent');
  if (staffDetails) staffDetails.innerHTML = '';
  document.getElementById('staffDetailsDialog')?.classList.add('hidden');
  document.getElementById('accountSecurityDialog')?.close();
  currentUid = null;
  if (typeof SchoolHubSyncQueue !== 'undefined') SchoolHubSyncQueue.disable().catch(() => {});
  window.SchoolHubServiceAccess?.stop();
  stopNotificationListener();
  hideNotificationCenter(true);
  currentSchoolId = null;
  currentRole = null;
  currentStatus = null;
  currentAssignedClassIds = [];
  currentAssignedSubjectIds = [];
  currentUserData = null;
  sessionReady = false;
  sessionDataReady = false;
  cloudHydrationInProgress = false;
  document.documentElement?.classList.remove('schoolhub-home');

  // Remove any stale rendered content immediately. Local/cloud records are
  // deliberately NOT deleted here because they belong to their school
  // namespace and may be reused after that same school logs in again.
  try {
    const ids = ['quickAccessList', 'classList', 'studentList', 'subjectList', 'staffList', 'statsSummary'];
    ids.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    });
  } catch (e) {}
}

function beginSessionTransition() {
  document.getElementById('myStaffProfileDialog')?.remove();
  sessionGeneration += 1;
  resetWorkspaceState();
  showSyncingMessage();
  showAuthGate();
  return sessionGeneration;
}

async function signOutAndReset() {
  if (typeof clearNotificationRoute === 'function') clearNotificationRoute();
  const signingOutUid = currentUid || (firebase.auth && firebase.auth().currentUser ? firebase.auth().currentUser.uid : '');
  clearVerifiedLocalSession(signingOutUid);
  offlineAuthenticatedMode = false;
  updateOfflineModeBanner();

  // Invalidate all old async work immediately. The login form must be released
  // locally without waiting for Firebase signOut() or onAuthStateChanged.
  // Firebase persistence/network can be slow on mobile PWAs, and waiting here
  // was the reason the user could be trapped on the "Syncing…" screen until
  // a page refresh.
  const token = beginSessionTransition();
  manualSignOutInProgress = true;

  // Immediately expose a clean sign-in form. No previous session data or role
  // is retained, and no cloud operation is allowed to block this transition.
  resetWorkspaceState();
  hideSyncingMessage();
  hideSchoolChoiceGate(); hidePendingGate(); hideDisabledGate();
  renderAuthForm();
  showAuthGate();

  let signedOut = false;
  try {
    await firebase.auth().signOut();
    signedOut = true;
  } catch (err) {
    // Sign-out failures must not trap the user behind a loading screen. The
    // local session has already been invalidated. Show the error on the clean
    // sign-in screen so the user can retry or refresh if Firebase is offline.
    if (token === sessionGeneration) setAuthError('Could not sign out: ' + err.message);
  } finally {
    if (token === sessionGeneration) {
      resetWorkspaceState();
      hideSyncingMessage();
      hideSchoolChoiceGate(); hidePendingGate(); hideDisabledGate();
      renderAuthForm();
      if (signedOut) showPublicLanding();
      else showAuthGate();
    }
    manualSignOutInProgress = false;
  }
}
function isHeadTeacher() {
  return currentRole === 'headteacher' && currentStatus === 'active';
}

function isTeacher() {
  return currentRole === 'teacher' && currentStatus === 'active';
}
function canCollectSchoolFees() {
  return isHeadTeacher() || (isTeacher() && currentUserData?.canCollectFees === true);
}
function canMarkStaffAttendance() {
  if (isHeadTeacher()) return true;
  if (!isTeacher() || currentUserData?.canMarkStaffAttendance !== true || !currentUserData.staffId) return false;
  const linkedStaff = DB.get(KEYS.staff, []).find(staff => staff.id === currentUserData.staffId);
  return linkedStaff?.userUid === currentUid && String(linkedStaff.role || '').trim().toLowerCase() === 'assistant head teacher';
}

function accessibleClassIds() {
  if (isHeadTeacher() || isActiveGuest()) return DB.get(KEYS.classes, []).map(c => c.id);
  if (isTeacher()) return Array.isArray(currentAssignedClassIds) ? currentAssignedClassIds : [];
  return [];
}

function getAccessibleClasses() {
  const ids = new Set(accessibleClassIds());
  const levelOrder = { 'early-years': 0, primary: 1, jhs: 2 };
  return DB.get(KEYS.classes, []).filter(c => ids.has(c.id)).sort((a, b) =>
    (levelOrder[a.level] ?? 1) - (levelOrder[b.level] ?? 1) ||
    String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true })
  );
}

function getAccessibleStudents(options) {
  const opts = options || {};
  const ids = new Set(accessibleClassIds());
  return DB.get(KEYS.students, []).filter(s =>
    ids.has(s.classId) && (opts.includeInactive === true || s.isActive !== false)
  );
}

function studentClassIdForYear(student, year) {
  if (!student) return '';
  const history = student.classHistory && typeof student.classHistory === 'object' ? student.classHistory : {};
  return history[String(year || '')] || student.classId || '';
}

function studentsForClassYear(classId, year) {
  if (!classId || !canAccessClass(classId)) return [];
  const currentYear = String(DB.get(KEYS.settings, {}).currentYear || '');
  const requestedYear = String(year || '');
  return DB.get(KEYS.students, []).filter(student => {
    if (studentClassIdForYear(student, requestedYear) !== classId) return false;
    // In the active academic year, completed/leaving students stay archived
    // but must not reappear on current rolls. Historical years include them.
    if (requestedYear === currentYear && student.isActive === false) return false;
    return true;
  });
}

function subjectOrderValue(subject, fallbackIndex) {
  const n = Number(subject && subject.order);
  return Number.isFinite(n) ? n : fallbackIndex;
}

function sortSubjectsByOrder(subjects) {
  return subjects.slice().sort((a, b) => {
    const ao = subjectOrderValue(a, 0);
    const bo = subjectOrderValue(b, 0);
    return ao - bo || String(a.name || '').localeCompare(String(b.name || '')) || String(a.id || '').localeCompare(String(b.id || ''));
  });
}

// Existing Phase 3 subject records did not have an explicit order field.
// Preserve their current local order the first time we encounter them, then
// keep a stable numeric order for Firestore and aggregate calculations.
function ensureSubjectOrder(subjects) {
  let changed = false;
  subjects.forEach((subject, index) => {
    if (!Number.isFinite(Number(subject.order))) {
      subject.order = index;
      changed = true;
    }
  });
  const sorted = sortSubjectsByOrder(subjects);
  sorted.forEach((subject, index) => {
    if (Number(subject.order) !== index) {
      subject.order = index;
      changed = true;
    }
  });
  if (changed) {
    subjects.length = 0;
    sorted.forEach(subject => subjects.push(subject));
  }
  return changed;
}

// Subject names are the school's human-facing identity for a subject.  IDs
// can differ after an import or a sync retry, so use a conservative name key
// when looking for accidental duplicates.
function subjectNameKey(name) {
  return String(name == null ? '' : name)
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleLowerCase();
}

function subjectScorePartHasValue(value) {
  // Zero is a valid score. Blank strings and null values are not scores.
  // Older builds could leave {c:''}, {e:null} or {} after clearing cells.
  if (value === undefined || value === null) return false;
  if (typeof value === 'string' && value.trim() === '') return false;
  return Number.isFinite(Number(value));
}

function subjectEntryHasScore(entry) {
  return !!entry && typeof entry === 'object'
    && (subjectScorePartHasValue(entry.c) || subjectScorePartHasValue(entry.e));
}

function subjectHasSavedScores(subjectId, grades) {
  return Object.keys(grades && typeof grades === 'object' ? grades : {}).some(gradeKey => {
    const classGrades = grades[gradeKey];
    return Object.keys(classGrades && typeof classGrades === 'object' ? classGrades : {}).some(studentId =>
      subjectEntryHasScore(classGrades[studentId] && classGrades[studentId][subjectId])
    );
  });
}

// The recovery cache can contain default subjects from an older browser
// install. Once Firestore has returned a non-empty authoritative subject
// collection, do not let unscored cache-only subjects reappear in the Head
// Teacher list. A cache-only subject with scores is retained for safety.
function removeUnscoredSubjectsAbsentFromCloud(subjects, grades, cloudSubjectIds) {
  if (!cloudSubjectIds || !cloudSubjectIds.size) return { subjects, changed: false, removed: 0 };
  const kept = (Array.isArray(subjects) ? subjects : []).filter(subject =>
    cloudSubjectIds.has(subject.id) || subjectHasSavedScores(subject.id, grades)
  );
  const removed = (Array.isArray(subjects) ? subjects.length : 0) - kept.length;
  if (removed) ensureSubjectOrder(kept);
  return { subjects: kept, changed: removed > 0, removed };
}

// Merge duplicate subject IDs into the first subject in display order.  A
// duplicate is removed only when every saved score can be represented by the
// kept subject. If two different values exist for the same pupil/score part,
// the duplicate is deliberately retained: silently choosing one would lose a
// scored result. This makes the repair safe to run repeatedly.
function repairDuplicateSubjects(subjects, grades) {
  const ordered = sortSubjectsByOrder(Array.isArray(subjects) ? subjects : []);
  const repairedGrades = grades && typeof grades === 'object' ? grades : {};
  const byName = new Map();
  const removedIds = new Set();
  let movedScores = 0;
  let protectedDuplicates = 0;

  ordered.forEach(subject => {
    const key = subjectNameKey(subject && subject.name);
    if (!key) return;
    const kept = byName.get(key);
    if (!kept) {
      byName.set(key, subject);
      return;
    }

    let conflict = false;
    Object.keys(repairedGrades).forEach(gradeKey => {
      const classGrades = repairedGrades[gradeKey];
      if (!classGrades || typeof classGrades !== 'object') return;
      Object.keys(classGrades).forEach(studentId => {
        const studentGrades = classGrades[studentId];
        const duplicateScore = studentGrades && studentGrades[subject.id];
        if (!subjectEntryHasScore(duplicateScore)) return;
        const keptScore = studentGrades[kept.id];
        ['c', 'e'].forEach(part => {
          if (duplicateScore[part] !== undefined && keptScore && keptScore[part] !== undefined
              && Number(duplicateScore[part]) !== Number(keptScore[part])) conflict = true;
        });
      });
    });
    if (conflict) {
      protectedDuplicates++;
      return;
    }

    Object.keys(repairedGrades).forEach(gradeKey => {
      const classGrades = repairedGrades[gradeKey];
      if (!classGrades || typeof classGrades !== 'object') return;
      Object.keys(classGrades).forEach(studentId => {
        const studentGrades = classGrades[studentId];
        const duplicateScore = studentGrades && studentGrades[subject.id];
        if (!subjectEntryHasScore(duplicateScore)) return;
        if (!studentGrades[kept.id]) studentGrades[kept.id] = {};
        ['c', 'e'].forEach(part => {
          if (duplicateScore[part] !== undefined && studentGrades[kept.id][part] === undefined) {
            studentGrades[kept.id][part] = duplicateScore[part];
            movedScores++;
          }
        });
        delete studentGrades[subject.id];
      });
    });
    removedIds.add(subject.id);
  });

  const repairedSubjects = ordered.filter(subject => !removedIds.has(subject.id));
  if (removedIds.size) ensureSubjectOrder(repairedSubjects);
  return { subjects: repairedSubjects, grades: repairedGrades, changed: removedIds.size > 0, removed: removedIds.size, movedScores, protectedDuplicates };
}

function getAccessibleSubjects() {
  const all = DB.get(KEYS.subjects, []);
  const ordered = sortSubjectsByOrder(all);
  if (isHeadTeacher() || isActiveGuest()) return ordered;
  const ids = new Set(Array.isArray(currentAssignedSubjectIds) ? currentAssignedSubjectIds : []);
  return ordered.filter(s => ids.has(s.id));
}

const EARLY_YEARS_SUBJECTS = ['Literacy', 'Numeracy', 'Creative Arts', 'Our World, Our People'];
function classSubjectPeriodKey(term, year) { return encodeURIComponent(String(term || '') + '__' + String(year || '')); }
function classSubjectSet(classId, term, year) {
  const item = DB.get(KEYS.classes, []).find(c => c.id === classId) || {};
  const settings = DB.get(KEYS.settings, {});
  const selectedTerm = term === undefined ? settings.currentTerm : term;
  const selectedYear = year === undefined ? settings.currentYear : year;
  const saved = item.subjectSets && item.subjectSets[classSubjectPeriodKey(selectedTerm, selectedYear)];
  if (saved && Array.isArray(saved.ids)) return { level: saved.level || 'primary', ids: saved.ids };
  // A class edited today must not silently rewrite older reports.
  const past = item.subjectSets && (selectedTerm !== settings.currentTerm || selectedYear !== settings.currentYear);
  if (past) return { level: 'legacy', ids: null };
  return { level: item.level || 'primary', ids: Array.isArray(item.subjectIds) ? item.subjectIds : null };
}
function subjectsForClass(classId, term, year, complete = false) {
  const available = complete && canPrintClassReports(classId)
    ? sortSubjectsByOrder(DB.get(KEYS.subjects, [])) : getAccessibleSubjects();
  const set = classSubjectSet(classId, term, year);
  if (set.ids) {
    const byId = new Map(available.map(subject => [subject.id, subject]));
    return set.ids.map(id => byId.get(id)).filter(Boolean);
  }
  return available.filter(subject => !subject.earlyYearsOnly);
}

function canAccessClass(classId) {
  return accessibleClassIds().indexOf(classId) !== -1;
}

function canPrintClassReports(classId){
  return isHeadTeacher()||isActiveGuest()||(isTeacher()&&currentStatus==='active'&&canAccessClass(classId)&&Array.isArray(currentUserData?.formClassIds)&&currentUserData.formClassIds.includes(classId));
}
function reportSubjectsForClass(classId, term, year){return subjectsForClass(classId, term, year, true);}
function hasReportScore(value, max) {
  return (typeof value === 'number' || typeof value === 'string') && String(value).trim() !== ''
    && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= max;
}
function reportReadinessFor(result, subjects = [], scores = null, simple = false) {
 const entries = Array.isArray(result?.entries) ? result.entries : [];
 const selected = Array.isArray(subjects) ? subjects : [];
 const enteredComponents = selected.reduce((count, subject) => {
   const saved = scores?.[subject.id] || {};
   return count + (simple ? Number(hasReportScore(saved.e, 100)) : Number(hasReportScore(saved.c, 60)) + Number(hasReportScore(saved.e, 100)));
 }, 0);
 const included = entries.map(entry => String(entry.subject?.name || 'Unnamed subject'));
 const enteredIds = new Set(entries.map(entry => String(entry.subject?.id || '')));
 const missing = selected.filter(subject => !enteredIds.has(String(subject.id))).map(subject => {
   const saved = scores?.[subject.id];
   const parts = simple ? ['Exam'] : ['Class', 'Exam'];
   const missingParts = parts.filter(part => !hasReportScore(saved?.[part === 'Class' ? 'c' : 'e'], part === 'Class' ? 60 : 100));
   return `${String(subject.name || 'Unnamed subject')} (${missingParts.length ? missingParts.join(' and ') : 'result unavailable'})`;
 });
 const expected = Math.max(Number(result?.subjectCount) || 0, selected.length, entries.length);
 const unavailable = Math.max(0, expected - entries.length - missing.length);
 if (unavailable) missing.push(`${unavailable} selected subject${unavailable === 1 ? '' : 's'} unavailable in this class`);
 const status = !enteredComponents && !(scores == null && entries.length) ? 'no-scores' : missing.length ? 'incomplete' : 'ready';
 return { status, included, missing, expected, enteredComponents };
}
function confirmParentReportCompleteness(results, subjects = [], classGrades = {}, simple = false){
 const incomplete=results.map(result => ({ result, readiness: reportReadinessFor(result, subjects, classGrades?.[result.student?.id], simple) })).filter(item=>item.readiness.status === 'incomplete');
 if(!incomplete.length)return true;
 const preview = incomplete.slice(0, 8).map(({result, readiness}) => `${result.student?.name || 'Learner'}: missing ${readiness.missing.join(', ') || 'all selected scores'}; PDF includes ${readiness.included.join(', ') || 'no subjects'}.`);
 return confirm(`${incomplete.length} learner(s) have incomplete subject results.\n\n${preview.join('\n')}${incomplete.length > preview.length ? `\n… and ${incomplete.length - preview.length} more. Review the readiness list in Reports.` : ''}\n\nCheck that teachers have saved and synced their scores. Generate the incomplete report${results.length === 1 ? '' : 's'} anyway?`);
}
async function requireParentReportAccess(classId){
  if(!canPrintClassReports(classId)){alert('Only the Head Teacher or assigned class/form teacher can print complete parent report cards. Export your subject results from Grades instead.');return false;}
  if(isActiveGuest())return true;
  if(navigator.onLine===false||offlineAuthenticatedMode)return true; // Previously verified access; existing offline assets/fees safeguards still apply.
  const token=sessionGeneration,uid=currentUid,school=currentSchoolId;
  await safetyCall('authorizeParentReports',{classId,expectedSchoolId:school});
  return isCurrentSession(token,uid,school)&&canPrintClassReports(classId);
}
function canAccessSubject(subjectId) {
  if (isHeadTeacher() || isActiveGuest()) return true;
  return Array.isArray(currentAssignedSubjectIds) && currentAssignedSubjectIds.indexOf(subjectId) !== -1;
}

function requireHeadTeacher(action) {
  if (isActiveGuest()) return true; // Local workspace only; never grants a school role.
  if (!isHeadTeacher()) {
    alert('Only the Head Teacher can ' + action + '.');
    return false;
  }
  return true;
}

function requireClassAccess(classId) {
  if (!canAccessClass(classId)) {
    const cls = DB.get(KEYS.classes, []).find(c => c.id === classId);
    alert(cls ? `You are not assigned to ${cls.name}. Ask your Head Teacher to review your class assignments.` : 'This class is no longer available in your assignments. Select an assigned class, or ask your Head Teacher to review your assignments.');
    return false;
  }
  return true;
}



const KEYS = {
  get settings() { return ns('arc_settings'); },
  get classes() { return ns('arc_classes'); },
  get subjects() { return ns('arc_subjects'); },
  get students() { return ns('arc_students'); },
  get grades() { return ns('arc_grades'); },
  get attendance() { return ns('arc_attendance'); },
  get teacherAttendance() { return ns('arc_teacher_attendance'); },
  get schoolCalendar() { return ns('arc_school_calendar'); },
  get remarks() { return ns('arc_remarks'); },
  get staff() { return ns('arc_staff'); },
  get activity() { return ns('arc_activity'); },
  get billing() { return ns('arc_billing'); }
};

/* ---------- audit trail / activity log ---------- */
const AUDIT_MAX_LOCAL = 100;
function auditActor() {
  const u = FIREBASE_ENABLED && firebase.auth && firebase.auth().currentUser ? firebase.auth().currentUser : null;
  return { uid: currentUid || (u && u.uid) || 'local', email: (u && u.email) || '', name: String((currentUserData && (currentUserData.displayName || currentUserData.name)) || '').trim(), role: currentRole || 'guest' };
}
function auditLocal(action, entity, entityId, summary) {
  try {
    const items = DB.get(KEYS.activity, []); const actor = auditActor();
    items.unshift({ id: uid(), at: new Date().toISOString(), action, entity, entityId: entityId || '', summary: summary || '', actor });
    DB.set(KEYS.activity, items.slice(0, AUDIT_MAX_LOCAL));
  } catch (e) { console.warn('Could not save local activity:', e); }
}
function auditAction(action, entity, entityId, summary) {
  if (!sessionReady && FIREBASE_ENABLED) return Promise.resolve();
  auditLocal(action, entity, entityId, summary);
  if (!FIREBASE_ENABLED || !currentSchoolId || !firebase.firestore) return Promise.resolve();
  const actor = auditActor();
  return schoolRef().collection('activity').add({ uid: actor.uid, email: actor.email, actorName: actor.name, role: actor.role, action: String(action || ''), entity: String(entity || ''), entityId: String(entityId || ''), summary: String(summary || '').slice(0, 300), createdAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(err => console.warn('Activity log write failed:', err));
}
function formatActivityTime(value) {
  const d = value && value.toDate ? value.toDate() : new Date(value || 0);
  return isNaN(d.getTime()) ? '—' : d.toLocaleString();
}
function activityIcon(action) { if (/delete|remove|reject|disable/i.test(action)) return '✕'; if (/create|add|approve/i.test(action)) return '+'; if (/login|logout/i.test(action)) return '↪'; return '✓'; }
function renderActivityRows(rows) {
  const list = document.getElementById('activityLogList'); if (!list) return;
  if (!rows.length) { list.innerHTML = '<li class="empty">No activity has been recorded yet.</li>'; return; }
  list.innerHTML = rows.map(r => { const actor = r.actorName || r.email || r.actor?.name || r.actor?.email || r.role || 'User'; return `<li class="activity-item"><span class="activity-icon">${activityIcon(r.action)}</span><div><strong>${escapeHtml(r.summary || `${r.action || 'Activity'} · ${r.entity || ''}`)}</strong><div class="meta">${escapeHtml(actor)} · ${escapeHtml(r.role || r.actor?.role || '')} · ${escapeHtml(formatActivityTime(r.createdAt || r.at))}</div></div></li>`; }).join('');
}
async function loadActivityLog() {
  const list = document.getElementById('activityLogList'), status = document.getElementById('activityLogStatus'); if (!list) return;
  list.innerHTML = '<li class="empty">Loading activity…</li>';
  try {
    if (FIREBASE_ENABLED && currentSchoolId && firebase.firestore) {
      let q = schoolRef().collection('activity');
      if (!isHeadTeacher()) q = q.where('uid', '==', currentUid);
      q = q.limit(100);
      const snap = await q.get(); const rows=[]; snap.forEach(doc => rows.push(Object.assign({id:doc.id}, doc.data())));
      rows.sort((a,b) => { const da = a.createdAt && a.createdAt.toMillis ? a.createdAt.toMillis() : new Date(a.at || 0).getTime(); const db = b.createdAt && b.createdAt.toMillis ? b.createdAt.toMillis() : new Date(b.at || 0).getTime(); return db - da; });
      renderActivityRows(rows); if (status) status.textContent = `${rows.length} cloud activities shown.`;
    } else {
      const rows = DB.get(KEYS.activity, []).slice(0,100); renderActivityRows(rows); if (status) status.textContent = `${rows.length} local activities shown.`;
    }
  } catch (e) {
    const rows = DB.get(KEYS.activity, []).slice(0,100); renderActivityRows(rows); if (status) status.textContent = `Cloud activity unavailable. Showing ${rows.length} local activities.`;
  }
}

const DEFAULT_SUBJECTS = [
  'English Language','Mathematics','Science','History',
  'Rel. & Moral Edu. (RME)','Creative Arts','Computing','Ghanaian Language'
];

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

function repairTeacherDefaultQueue() {
  if (!isTeacher()) return;
  // Teachers cannot author these fields. Retain their cached values for
  // recovery, but stop treating old startup defaults as outbound edits.
  ['settings', 'classes', 'subjects', 'staff', 'teacherAttendance', 'schoolCalendar'].forEach(field => {
    clearSyncDirty(KEYS[field], dirtyIdsFor(KEYS[field]));
    syncErrors.delete(KEYS[field]);
  });
}

function ensureDefaults() {
  if (isTeacher()) { repairTeacherDefaultQueue(); return; }
  if (DB.get(KEYS.subjects, null) === null) {
    // Keep the sample subject set for Guest/local trials only. A signed-in
    // school must never gain subjects silently from a browser startup.
    const initialSubjects = isActiveGuest()
      ? DEFAULT_SUBJECTS.map((name, order) => ({ id: uid(), name, order }))
      : [];
    DB.set(KEYS.subjects, initialSubjects, FIREBASE_ENABLED ? { skipCloudSync: true } : undefined);
  } else {
    const subjects = DB.get(KEYS.subjects, []);
    if (Array.isArray(subjects) && ensureSubjectOrder(subjects)) DB.set(KEYS.subjects, subjects);
  }
  if (DB.get(KEYS.settings, null) === null) {
    DB.set(KEYS.settings, FIREBASE_ENABLED ? {} : {
      registeredEmisNumber: '', schoolName: '', address: '', email: '', logo: '',
      currentTerm: 'Term 1', currentYear: '', attendanceOutOf: '', nextTermBegins: '',
      reportLayout: 'standard', reportTheme: 'bw', headTeacherId: '', termDates: {}
    }, {skipCloudSync:true});
  }
  if (DB.get(KEYS.classes, null) === null) DB.set(KEYS.classes, []);
  if (DB.get(KEYS.students, null) === null) DB.set(KEYS.students, []);
  if (DB.get(KEYS.grades, null) === null) DB.set(KEYS.grades, {});
  if (DB.get(KEYS.attendance, null) === null) DB.set(KEYS.attendance, {});
  if (DB.get(KEYS.teacherAttendance, null) === null) DB.set(KEYS.teacherAttendance, {});
  if (DB.get(KEYS.schoolCalendar, null) === null) DB.set(KEYS.schoolCalendar, {});
  if (DB.get(KEYS.remarks, null) === null) DB.set(KEYS.remarks, {});
  if (DB.get(KEYS.staff, null) === null) DB.set(KEYS.staff, []);
  if (DB.get(KEYS.billing, null) === null) DB.set(KEYS.billing, { balance: 0, currency: 'GHS', updatedAt: null });
}

// Shared helper: fill a <select> with staff options ("— None —" first).
// Class Teacher selection excludes support roles but keeps an existing
// ineligible assignment visible until the Head Teacher corrects it.
function fillStaffSelect(sel, selectedId, teachingOnly = false) {
  const staff = DB.get(KEYS.staff, []);
  const opts = ['<option value="">— None —</option>'].concat(
    staff.filter(s => !teachingOnly || isTeacherAccountStaffRole(s.role) || s.id === selectedId)
      .map(s => `<option value="${escapeHtml(s.id)}" ${s.id === selectedId ? 'selected' : ''}>${escapeHtml(s.name)}${s.role ? ' (' + escapeHtml(s.role) + ')' : ''}${teachingOnly && !isTeacherAccountStaffRole(s.role) ? ' · Ineligible role — choose a teacher or None' : ''}</option>`)
  );
  if (teachingOnly && selectedId && !staff.some(s => s.id === selectedId))
    opts.push(`<option value="${escapeHtml(selectedId)}" selected>Missing Staff record · choose a teacher or None</option>`);
  sel.innerHTML = opts.join('');
}

function validClassTeacherSelection(staffId) {
  if (!staffId) return true;
  const staff = DB.get(KEYS.staff, []).find(s => s.id === staffId);
  if (staff && isTeacherAccountStaffRole(staff.role)) return true;
  alert('Choose a Teacher, Head Teacher or Assistant Head Teacher as Class Teacher, or select None. Support Staff cannot hold this role.');
  return false;
}

/* ---------- grading & remark bands (school's own scale) ---------- */
const GRADE_BANDS = [
  { min: 80, grade: 1 }, { min: 75, grade: 2 }, { min: 70, grade: 3 },
  { min: 65, grade: 4 }, { min: 60, grade: 5 }, { min: 50, grade: 6 },
  { min: 45, grade: 7 }, { min: 40, grade: 8 }, { min: 0, grade: 9 }
];
const REMARK_BANDS = [
  { min: 80, label: 'Highly Proficient' },
  { min: 54, label: 'Proficient' },
  { min: 46, label: 'Approaching Proficiency' },
  { min: 40, label: 'Developing' },
  { min: 0, label: 'Emerging' }
];
// This is a school-selected BECE-style estimate from the supplied table.
// WAEC's actual BECE grade boundaries vary by subject and examination year.
const WAEC_STYLE_BANDS = [
  { min: 80, max: 100, grade: 1, label: 'Highest' },
  { min: 70, max: 79, grade: 2, label: 'Higher' },
  { min: 65, max: 69, grade: 3, label: 'High' },
  { min: 60, max: 64, grade: 4, label: 'High Average' },
  { min: 55, max: 59, grade: 5, label: 'Average' },
  { min: 50, max: 54, grade: 6, label: 'Low Average' },
  { min: 45, max: 49, grade: 7, label: 'Low' },
  { min: 40, max: 44, grade: 8, label: 'Lower' },
  { min: 0, max: 39, grade: 9, label: 'Lowest' }
];
// School-defined numeric scale for Nursery/KG; not NaCCA's official KG assessment.
const EARLY_YEARS_BANDS = [
  { min: 80, max: 100, grade: 'A', label: 'Excellent' },
  { min: 70, max: 79, grade: 'B', label: 'Very Good' },
  { min: 60, max: 69, grade: 'C', label: 'Good' },
  { min: 50, max: 59, grade: 'D', label: 'Pass' },
  { min: 0, max: 49, grade: 'E', label: 'Needs Improvement' }
];

function getGradeFor(total, scheme = '50-50') {
  if (scheme === 'early-years') return EARLY_YEARS_BANDS.find(b => total >= b.min)?.grade ?? 'E';
  if (scheme === '30-70') return WAEC_STYLE_BANDS.find(b => total >= b.min)?.grade ?? 9;
  for (const b of GRADE_BANDS) { if (total >= b.min) return b.grade; }
  return 9;
}
function getRemarkFor(total, scheme = '50-50') {
  if (scheme === 'early-years') return EARLY_YEARS_BANDS.find(b => total >= b.min)?.label || 'Needs Improvement';
  if (scheme === '30-70') return WAEC_STYLE_BANDS.find(b => total >= b.min)?.label || 'Lowest';
  for (const b of REMARK_BANDS) { if (total >= b.min) return b.label; }
  return 'Emerging';
}

function gradeKey(classId, term, year) { return `${classId}__${term}__${year}`; }

function clampScore(raw, max) {
  if (raw === '') return '';
  let n = Number(raw);
  if (isNaN(n)) return '';
  if (n < 0) n = 0;
  if (n > max) n = max;
  return n;
}

// A school's selected weights are saved for each term so later changes do not
// recalculate past report cards. Schools without this setting retain 50/50.
function gradingWeights(settings, term, year) {
  const period = term && year ? `${term}__${year}` : '';
  const saved = period && settings?.gradingWeightsByTerm?.[period];
  const current = term === settings?.currentTerm && year === settings?.currentYear;
  const preset = saved || (current ? settings?.gradingWeightPreset : '') || '50-50';
  return preset === '30-70' ? { class: 30, exam: 70 } : { class: 50, exam: 50 };
}
function scaleClass(raw, weight = 50) { return Math.round((raw / 60) * weight); }
function scaleExam(raw, weight = 50) { return Math.round((raw / 100) * weight); }

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/* ---------- persistent navigation state ---------- */
const NAV_VIEW_KEY = 'arc_last_view';
const NAV_ATTENDANCE_TAB_KEY = 'arc_last_attendance_tab';
const VALID_ATTENDANCE_TABS = ['students','teachers','non-teaching','calendar','summary','follow-up','analysis','reports'];

function getSavedNavigation() {
  let view = localStorage.getItem(NAV_VIEW_KEY) || 'home';
  const allowed = views; // Keep restoration aligned with every supported view, including Fees and Billing.
  if (allowed.indexOf(view) === -1) view = 'home';
  let attendanceTab = localStorage.getItem(NAV_ATTENDANCE_TAB_KEY) || 'students';
  if (VALID_ATTENDANCE_TABS.indexOf(attendanceTab) === -1) attendanceTab = 'students';
  return { view, attendanceTab };
}

function saveNavigationState(view) {
  if (!view || !sessionDataReady) return;
  localStorage.setItem(NAV_VIEW_KEY, view);
}

function saveAttendanceTabState(mode) {
  if (!sessionDataReady || VALID_ATTENDANCE_TABS.indexOf(mode) === -1) return;
  localStorage.setItem(NAV_ATTENDANCE_TAB_KEY, mode);
}

/* ---------- view switching ---------- */
const views = ['operations', 'app-settings', 'outgoing-mail', 'help-about', 'supervision', 'school-calendar', 'home', 'setup', 'admissions', 'staff', 'classes', 'students', 'subjects', 'attendance', 'grades', 'remarks', 'reports', 'billing', 'fees', 'history', 'manage-teachers', 'activity', 'communications', 'parent-portal', 'school-chat'];
let browserViewHistoryContext = '';
let restoringBrowserView = false;
function browserViewContext() {
  const generation = typeof sessionGeneration === 'undefined' ? 0 : sessionGeneration;
  const uid = typeof currentUid === 'undefined' ? '' : (currentUid || 'guest');
  const school = typeof currentSchoolId === 'undefined' ? '' : (currentSchoolId || 'guest');
  const role = typeof currentRole === 'undefined' ? '' : (currentRole || 'guest');
  return [generation, uid, school, role].join('|');
}
function recordBrowserView(name) {
  const history = window.history;
  if (!history || typeof history.pushState !== 'function' || typeof history.replaceState !== 'function') return;
  const context = browserViewContext();
  const prior = history.state && typeof history.state === 'object' ? history.state : {};
  if (browserViewHistoryContext !== context) {
    browserViewHistoryContext = context;
    try {
      const home = { ...prior, schoolHubView: 'home', schoolHubContext: context, schoolHubDepth: 0 };
      history.replaceState(home, '');
      if (name !== 'home') history.pushState({ ...home, schoolHubView: name, schoolHubDepth: 1 }, '');
    } catch (error) {
      browserViewHistoryContext = '';
      console.warn('SchoolHub view history is unavailable:', error);
    }
    return;
  }
  if (restoringBrowserView || (prior.schoolHubContext === context && prior.schoolHubView === name)) return;
  try {
    const depth = Number.isSafeInteger(prior.schoolHubDepth) ? prior.schoolHubDepth : 0;
    history.pushState({ ...prior, schoolHubView: name, schoolHubContext: context, schoolHubDepth: depth + 1 }, '');
  } catch (error) {
    console.warn('SchoolHub could not add this view to browser history:', error);
  }
}
function goHomeFromSubView() {
  const history = window.history;
  const state = history?.state;
  if (state?.schoolHubContext === browserViewContext() && Number.isSafeInteger(state.schoolHubDepth) && state.schoolHubDepth > 0 && typeof history.go === 'function') {
    restoringBrowserView = true;
    try { showView('home'); }
    finally { restoringBrowserView = false; }
    history.go(-state.schoolHubDepth);
    return;
  }
  showView('home');
}
function showView(name) {
  if (!enforceGuestTrial()) return;
  // Never render role-sensitive views while an authenticated session is still
  // being resolved. Guest mode explicitly marks itself ready before calling
  // proceedToApp().
  if (FIREBASE_ENABLED && !sessionReady) return;
  if (isTeacher() && ['setup', 'admissions', 'staff', 'classes', 'subjects', 'billing', 'manage-teachers', 'communications', 'outgoing-mail'].indexOf(name) !== -1) {
    name = 'home';
  }
  if (name === 'admissions' && !isHeadTeacher()) name = 'home';
  if (name === 'fees' && !canCollectSchoolFees()) name = 'home';
  if (name === 'parent-portal' && !(isHeadTeacher() || isTeacher())) name = 'home';
  if (name === 'school-chat' && !(isHeadTeacher() || isTeacher())) name = 'home';
  if (name !== 'school-chat') window.stopSchoolChatLive?.();
  if(name!=='manage-teachers'&&typeof clearCreatedTeacherCredentials==='function')clearCreatedTeacherCredentials();
  const schoolCalendarView = document.getElementById('view-school-calendar');
  if (name === 'school-calendar' && schoolCalendarView && schoolCalendarView.classList.contains('hidden')) {
    const settings = DB.get(KEYS.settings, {});
    const today = new Date();
    schoolCalendarTabState = {
      term: String(settings.currentTerm || 'Term 1'),
      year: String(settings.currentYear || today.getFullYear()),
      month: new Date(today.getFullYear(), today.getMonth(), 1)
    };
    editingSchoolCalendarTabDate = '';
  }
  views.forEach(v => {
    document.getElementById('view-' + v).classList.toggle('hidden', v !== name);
  });
  document.getElementById('backBtn').classList.toggle('hidden', name === 'home');
  document.getElementById('brandText').textContent = name === 'home' ? 'AlatiphA SchoolHub' : sectionTitle(name);

  // v28: identity/role may be ready before cloud data. Never render cached
  // school records from a previous session while the new session is syncing.
  // Persist the user's last valid page only after the current session's
  // school data is ready. During startup we deliberately do not overwrite the
  // saved page with the temporary Home view.
  saveNavigationState(name);

  if (FIREBASE_ENABLED && !sessionDataReady) {
    if (name !== 'home') {
      views.forEach(v => {
        document.getElementById('view-' + v).classList.toggle('hidden', v !== 'home');
      });
      document.getElementById('backBtn').classList.add('hidden');
      document.getElementById('brandText').textContent = 'AlatiphA SchoolHub';
    }
    renderHome();
    renderClasses();
    renderStudents();
    renderSubjects();
    renderStaff();
    window.scrollTo(0, 0);
    return;
  }

  recordBrowserView(name);
  document.documentElement?.classList.toggle('schoolhub-home', name === 'home');

  if (name === 'app-settings' || name === 'help-about') refreshProfileMenu();
  if (name === 'home') renderHome();
  if (name === 'setup') { refreshHeadTeacherSelect(); renderCloudSyncStatus(); renderYearRollover(); renderYearEndRestorePreview(); }
  if (name === 'students') renderStudentClassSelect();
  if (name === 'attendance') renderAttendanceView();
  if (name === 'school-calendar') renderSchoolCalendarTab();
  if (name === 'communications' && typeof window.renderSchoolCommunications === 'function') window.renderSchoolCommunications();
  if (name === 'outgoing-mail' && typeof window.renderSchoolMailSettings === 'function') window.renderSchoolMailSettings();
  if (name === 'admissions') window.renderAdmissionsSetup?.();
  if (name === 'grades') renderGradesClassSelect();
  if (name === 'remarks') renderRemarksClassSelect();
  if (name === 'reports') renderReportsClassSelect();
  if (name === 'billing') renderBilling();
  if (name === 'supervision' && typeof renderWeeklySupervision === 'function') renderWeeklySupervision();
  if (name === 'operations') {
    if (typeof renderSchoolOperations === 'function') renderSchoolOperations();
    else document.getElementById('operationsWrap').textContent = 'Loading school operations…';
  }
  if (name === 'fees') {
    const feeHost = document.getElementById('feesWrap');
    const feeContext = `${currentSchoolId}|${currentUid}|${sessionGeneration}`;
    if (!feeHost || !feeHost.children.length || feeHost.dataset.feeContext !== feeContext) {
      renderSchoolFees({ cacheFirst: true });
    }
  }
  if (name === 'history') {
    document.getElementById('startNewTermSection').classList.toggle('hidden', !(isHeadTeacher() || isActiveGuest()));
    renderHistoryTermYearSelect();
  }
  if (name === 'manage-teachers') renderManageTeachers();
  if (name === 'parent-portal') {
    const manager = document.getElementById('parentPortalManagementSection');
    if (manager) manager.hidden = !isHeadTeacher();
    if (isHeadTeacher()) window.renderParentPortalManager?.();
  }
  if (name === 'school-chat') window.renderSchoolChat?.();
  if (name === 'activity') loadActivityLog();
  renderClasses();
  renderStudents();
  renderSubjects();
  renderStaff();
  renderFloatingPill();
  window.refreshSchoolHubDrawer?.(name);
  showFloatingPill();
  window.scrollTo(0, 0);
  if (typeof flushNotificationTap === 'function') flushNotificationTap();
  if (typeof requestPendingNotificationTap === 'function') requestPendingNotificationTap();
}
function openLearnerCommunication(studentId, templateId = 'report-card') {
  if (!isHeadTeacher()) return;
  window.schoolHubCommunicationIntent = { studentId: String(studentId), templateId };
  showView('communications');
}
function openLearnerParentPortal(studentId) {
  if (!isHeadTeacher()) return;
  window.schoolHubParentPortalIntent = { studentId: String(studentId) };
  showView('parent-portal');
}
if (typeof window !== 'undefined') {
  window.openLearnerCommunication = openLearnerCommunication;
  window.openLearnerParentPortal = openLearnerParentPortal;
}

if (typeof window !== 'undefined') window.addEventListener?.('popstate', event => {
  if (!sessionReady || !sessionDataReady) return;
  const state = event.state;
  if (!state || state.schoolHubContext !== browserViewContext() || !views.includes(state.schoolHubView)) return;
  restoringBrowserView = true;
  try { showView(state.schoolHubView); }
  finally { restoringBrowserView = false; }
});

function refreshHeadTeacherSelect() {
  const settings = DB.get(KEYS.settings, {});
  fillStaffSelect(document.getElementById('headTeacherSelect'), settings.headTeacherId || '');
  updateHeadTeacherSignatureStatus();
}

function updateHeadTeacherSignatureStatus() {
  const selectedId = document.getElementById('headTeacherSelect')?.value;
  const host = document.getElementById('headTeacherSignatureStatus');
  if (!host) return;
  const member = DB.get(KEYS.staff, []).find(item => item.id === selectedId);
  host.replaceChildren();
  const message = document.createElement('span');
  message.textContent = !member ? 'Choose a Staff member to see signature status.' : member.signature || member.signatureUrl || member.signatureStoragePath ? 'Signature uploaded for this Staff member.' : 'No signature uploaded for this Staff member.';
  host.append(message);
  const source = member?.signature || member?.signatureUrl;
  if (source) {
    const preview = document.createElement('img');
    preview.src = source;
    preview.alt = 'Selected Head Teacher signature preview';
    preview.className = 'setup-signature-preview';
    host.append(preview);
  }
}
document.getElementById('headTeacherSelect')?.addEventListener('change', updateHeadTeacherSignatureStatus);
document.getElementById('manageHeadTeacherSignature')?.addEventListener('click', () => showView('staff'));

function sectionTitle(name) {
  if(name==='app-settings')return 'Settings';
  if(name==='outgoing-mail')return 'Outgoing email';
  if(name==='help-about')return 'Help & About';
  if(name==='fees')return 'Fees & Receipts';
  if(name==='communications')return 'Communications';
  if(name==='supervision')return 'Supervision and Observation';
  if(name==='school-calendar')return 'School Calendar';
  if(name==='operations')return 'Stores, Assets & Liabilities';
  if(name==='parent-portal')return 'Parent Portal';
  if(name==='school-chat')return 'Parent chat';
  const titles = {
    setup: 'Setup', admissions: 'Admissions', staff: 'Staff', classes: 'Classes', students: 'Students', subjects: 'Subjects',
    attendance: 'Attendance', grades: 'Grades', remarks: 'Remarks', reports: 'Reports', billing: 'Billing & Credits', history: 'Term History',
    'manage-teachers': 'Manage Teachers', activity: 'Activity Log'
  };
  return titles[name] || 'AlatiphA SchoolHub';
}

document.getElementById('backBtn').addEventListener('click', () => currentVisibleViewName() === 'school-chat' ? showView('parent-portal') : goHomeFromSubView());

/* ---------- v40 floating quick-access pill ---------- */
let floatingPillLastY = window.scrollY || 0, floatingPillTicking = false;
function floatingPillIcon(name) {
 const icons={home:'<svg viewBox="0 0 24 24"><path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10.5V20h13v-9.5"/></svg>',attendance:'<svg viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="16" rx="2"/><path d="M7 3v4M17 3v4M4 9h16"/><path d="m8 15 2 2 5-5"/></svg>',grades:'<svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',reports:'<svg viewBox="0 0 24 24"><path d="M6 3h9l4 4v14H6z"/><path d="M15 3v5h4M9 17v-3M12 17v-6M15 17v-4"/></svg>',profile:'<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 4-6 8-6s8 2 8 6"/></svg>'}; return icons[name]||'';
}
function currentVisibleViewName(){return views.find(v=>{const el=document.getElementById('view-'+v);return el&&!el.classList.contains('hidden')})||'home'}
function floatingPillItems(){return [{view:'home',label:'Home',icon:'home'},{view:'attendance',label:'Attendance',icon:'attendance'},{view:'grades',label:'Grades',icon:'grades'},{view:'reports',label:'Reports',icon:'reports'},{view:'profile',label:'Profile',icon:'profile'}]}
function renderFloatingPill(){let p=document.getElementById('schoolHubFloatingPill');if(!sessionReady&&FIREBASE_ENABLED){if(p)p.remove();return;}if(!p){p=document.createElement('nav');p.id='schoolHubFloatingPill';p.setAttribute('aria-label','Quick navigation');document.body.appendChild(p)}const active=currentVisibleViewName();p.innerHTML=floatingPillItems().map(i=>`<button type="button" data-view="${i.view}" class="${active===i.view?'active':''}">${floatingPillIcon(i.icon)}<span class="pill-label">${escapeHtml(i.label)}</span></button>`).join('');p.querySelectorAll('button').forEach(b=>b.addEventListener('click',event=>{p.classList.remove('pill-hidden');if(b.dataset.view==='profile'){event.stopPropagation();window.openSchoolHubDrawer?.({profile:true});return;}if(b.dataset.view==='home')goHomeFromSubView();else showView(b.dataset.view);renderFloatingPill()}))}
function showFloatingPill(){const p=document.getElementById('schoolHubFloatingPill');if(p)p.classList.remove('pill-hidden')}
function hideFloatingPill(){const p=document.getElementById('schoolHubFloatingPill');if(p)p.classList.add('pill-hidden')}
window.addEventListener('scroll',()=>{if(floatingPillTicking)return;floatingPillTicking=true;requestAnimationFrame(()=>{const y=Math.max(0,window.scrollY||document.documentElement.scrollTop||0),d=y-floatingPillLastY;if(y<80)showFloatingPill();else if(d>10)hideFloatingPill();else if(d<-10)showFloatingPill();floatingPillLastY=y;floatingPillTicking=false})},{passive:true});

/* ---------- Home dashboard ---------- */
const QUICK_ACCESS_CARDS = [
  {view:'fees',title:'Fees & Receipts',description:'Fee categories, pupil balances and receipts',headteacherOnly:true,icon:'<path d="M4 4h16v16H4z"/>'},
  {view:'communications',title:'Communications',description:'Prepare school messages and email drafts',headteacherOnly:true,icon:'<path d="M4 5h16v14H4z"/><path d="m4 7 8 6 8-6"/>'},
  {view:'parent-portal',title:'Parent Portal',description:'Family access and parent chat',icon:'<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2M17 8h4M19 6v4M17 15a5 5 0 0 1 4 5"/>'},
  { view: 'setup', title: 'Setup', description: 'School info, term, and report layout', headteacherOnly: true,
    icon: '<line x1="4" y1="6" x2="20" y2="6"/><circle cx="9" cy="6" r="2"/><line x1="4" y1="12" x2="20" y2="12"/><circle cx="15" cy="12" r="2"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="7" cy="18" r="2"/>' },
  { view: 'admissions', title: 'Admissions', description: 'Applications, accepting classes and public portal', headteacherOnly: true,
    icon: '<path d="M5 3h10l4 4v14H5z"/><path d="M15 3v5h4M8 12h8M8 16h8"/>' },
  { view: 'manage-teachers', title: 'Manage Teachers', description: 'Approve, assign classes, disable', headteacherOnly: true,
    icon: '<circle cx="9" cy="7" r="4"/><path d="M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2"/><path d="M17 8l3 3-3 3"/><path d="M20 11h-6"/>' },
  { view: 'staff', title: 'Staff', description: 'Staff records, ranks, and signatures', headteacherOnly: true,
    icon: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="10" x2="21" y2="10"/><line x1="8" y1="14" x2="13" y2="14"/><line x1="8" y1="17" x2="11" y2="17"/>' },
  { view: 'classes', title: 'Classes', description: 'Create and manage your classes', headteacherOnly: true,
    icon: '<polygon points="12 2 22 8 12 14 2 8 12 2"/><polyline points="2 14 12 20 22 14"/>' },
  { view: 'students', title: 'Students', description: 'Add, edit, search, and photo students',
    icon: '<circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 4-6 8-6s8 2 8 6"/>' },
  { view: 'subjects', title: 'Subjects', description: 'Manage the subjects taught', headteacherOnly: true,
    icon: '<path d="M4 4h8a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H4z"/><path d="M20 4h-8a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h9z"/>' },
  { view: 'attendance', title: 'Attendance', description: 'Record daily attendance and term totals',
    icon: '<path d="M6 3v4M18 3v4M4 6h16"/><rect x="4" y="5" width="16" height="16" rx="2"/><path d="M8 11h8M8 15h5"/>' },
  { view: 'grades', title: 'Grades', description: 'Enter class and exam scores',
    icon: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>' },
  { view: 'remarks', title: 'Remarks', description: 'Attendance, conduct, and comments',
    icon: '<path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>' },
  { view: 'reports', title: 'Reports', description: 'Generate PDFs, CSV, and view statistics',
    icon: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="9" y1="13" x2="9" y2="17"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="15" y1="15" x2="15" y2="17"/>' },
  {view:'operations',title:'Stores, Assets & Liabilities',description:'School stock, property, supplier bills and stock requests',icon:'<path d="M3 7h18v14H3zM3 7l9-5 9 5M12 7v14"/>'},
  {view:'supervision',title:'Supervision and Observation',description:'Weekly checks and classroom observations',icon:'<path d="M4 4h16v16H4zM7 8h10M7 12h10M7 16h6"/>'},
  {view:'school-calendar',title:'School Calendar',description:'Term dates, key dates and school days',icon:'<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18M8 14h3M14 14h2M8 17h3"/>'},
  { view: 'billing', title: 'Billing & Credits', description: 'Buy and manage school report credits',
    icon: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/><path d="M7 14h4"/><circle cx="17" cy="14" r="1"/>' },
  { view: 'activity', title: 'Activity Log', description: 'See who changed school data and when',
    icon: '<path d="M4 5h16v14H4z"/><path d="M8 9h8M8 13h6M8 17h4"/>' },
  { view: 'history', title: 'Term History', description: 'Browse and export past terms',
    icon: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 16 14"/>' }
];

function renderQuickAccessList() {
  const wrap = document.getElementById('quickAccessList');
  if (!wrap) return;
  if (FIREBASE_ENABLED && !sessionDataReady) {
    wrap.innerHTML = '<div class="empty">Loading your school workspace…</div>';
    return;
  }
  const homeOrder=['setup','staff','manage-teachers','classes','subjects','admissions','students','attendance','grades','remarks','reports','communications','parent-portal','fees','operations','supervision','school-calendar','activity','history'];
  const pinScope = [currentSchoolId || 'local', currentUid || currentUserData?.email || currentRole || 'guest'].join(':');
  const pinKey = `schoolhub_home_pins_v1:${pinScope}`;
  let pinned = [];
  try { pinned = JSON.parse(localStorage.getItem(pinKey) || '[]'); } catch (_) {}
  if (!Array.isArray(pinned)) pinned = [];
  const cards = QUICK_ACCESS_CARDS.slice()
    .sort((a,b)=>homeOrder.indexOf(a.view)-homeOrder.indexOf(b.view))
    .filter(c => c.view !== 'billing' && (!c.headteacherOnly || currentRole === 'headteacher' || (c.view === 'staff' && isActiveGuest()) || (c.view === 'fees' && canCollectSchoolFees())))
    .sort((a,b) => {
      const aPin = pinned.indexOf(a.view), bPin = pinned.indexOf(b.view);
      if (aPin >= 0 || bPin >= 0) return aPin < 0 ? 1 : bPin < 0 ? -1 : aPin - bPin;
      return homeOrder.indexOf(a.view) - homeOrder.indexOf(b.view);
    });
  wrap.innerHTML = cards.map(c => {
    const isPinned = pinned.includes(c.view);
    return `
      <div class="qa-card-item">
        <button type="button" class="qa-card" data-view="${c.view}">
          <span class="qa-icon"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${c.icon}</svg></span>
          <span class="qa-text"><span class="qa-title">${escapeHtml(c.title)}</span><span class="qa-desc">${escapeHtml(c.description)}</span></span>
        </button>
        <button type="button" class="qa-pin${isPinned ? ' is-pinned' : ''}" data-pin-view="${c.view}" aria-pressed="${isPinned}" aria-label="${isPinned ? 'Unpin' : 'Pin'} ${escapeHtml(c.title)} ${isPinned ? 'from' : 'to'} the top of Home" title="${isPinned ? 'Unpin from top of Home' : 'Pin to top of Home'}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.5 14.94 8.45l6.56.95-4.75 4.63 1.12 6.54L12 17.48l-5.87 3.09 1.12-6.54L2.5 9.4l6.56-.95L12 2.5Z"/></svg></button>
      </div>`;
  }).join('');
  wrap.querySelectorAll('.qa-card').forEach(btn => {
    btn.addEventListener('click', () => showView(btn.dataset.view));
  });
  wrap.querySelectorAll('.qa-pin').forEach(btn => {
    btn.addEventListener('click', () => {
      const view = btn.dataset.pinView;
      const next = pinned.includes(view) ? pinned.filter(item => item !== view) : [...pinned, view];
      try { localStorage.setItem(pinKey, JSON.stringify(next)); } catch (_) {}
      renderQuickAccessList();
      wrap.querySelector(`[data-pin-view="${view}"]`)?.focus();
    });
  });
}

/* ---------- Guided Tour ---------- */
// Bumping the number in this key would make the tour show again for
// everyone next time, if the content ever changes significantly.
const TOUR_SEEN_KEY = 'arc_tour_seen_v1';
let tourIndex = 0;

function tourSlidesForHeadTeacher() {
  return [
  {
    "title": "Welcome, Head Teacher",
    "body": "Start from Home for school work. Open the side drawer for Help & About, or use Profile → Help for this tour, Help & FAQ and the Complete user guide. Profile → Settings contains app controls."
  },
  {
    "title": "1. Install SchoolHub",
    "body": "Open SchoolHub online. On Sign in or Sign up, choose Install SchoolHub on this device. You can also use the installation banner or browser menu. Inside the workspace, Help & About → Install SchoolHub provides guidance. Installation is optional; sign in or choose the Guest trial next."
  },
  {
    "title": "2. Set up and approve teachers",
    "body": "Complete school and term settings, then prepare Staff, Classes and Subjects. Share the school join code, approve teachers in Manage Teachers and assign their classes and subjects. A verified email alone does not grant school access."
  },
  {
    "title": "Public admissions",
    "body": "In Admissions, save the school dates, instructions and privacy notice, then set each accepting class and its capacity. Enable the portal and share the school application link. Review applications, award or decline places, contact families and mark decisions sent. Link an accepted application after the matching pupil is enrolled and synced."
  },
  {
    "title": "3. Onboard pupils",
    "body": "In Students → Onboarding, expand Add Student for one pupil, Bulk add for one line per pupil, or Excel template to download, complete and import a spreadsheet. Bulk lines use Full name, Sex, optional Student ID; use F/M or Female/Male. Review spreadsheet imports before saving."
  },
  {
    "title": "4. Search and class totals",
    "body": "Choose a Class before Search, or choose All classes to search your accessible school records. Excel export and Print use that selection and search text. The class enrolment summary counts current pupils independently of the filters; Check for missing students is below the student table."
  },
  {
    "title": "5. Daily attendance",
    "body": "Select the correct class and date, mark attendance and save. Present + Late (day) and Absent (day) show the marks for that date; Times Open and average ratio remain term figures. Teacher attendance is separate. Swipe sideways inside wide tables; the narrow first column stays visible."
  },
  {
    "title": "6. Grades and reports",
    "body": "Enter scores and remarks for the selected class and subject, then save. Generate report cards from Reports. Primary and JHS need six complete subjects for an aggregate; Nursery/KG needs every subject selected for its class. Check missing-result notes before issuing a report."
  },
  {
    "title": "7. Weekly Supervision",
    "body": "Choose a Monday week start and review a teacher’s lesson plans, subject work, books and attendance register. Add feedback and follow-up. Teachers view only checks linked to their Staff record; official saves require internet."
  },
  {
    "title": "8. Fees & Receipts",
    "body": "Create fee categories and fee items, record payments and review confirmed balances, receipts, arrears and statements. Check any retained financial request before entering another copy. Billing & Credits is a separate service tool for SchoolHub subscriptions and report credits."
  },
  {
    "title": "9. Stores and requests",
    "body": "Use Stores, Assets & Liabilities to manage stock, requests and school property. Stock codes are assigned automatically. Receive, issue or correct stock with a reference; review teacher requests. A pending action is not a confirmed stock movement."
  },
  {
    "title": "10. Messages and push",
    "body": "Open Settings → Messages & Push. Head Teachers send to active teachers in their own school; school users do not send cross-school service messages. Under This device, enable push and allow browser notifications. Saved inbox messages and delivered device alerts are different confirmations."
  },
  {
    "title": "11. Offline & Sync Center",
    "body": "Supported saved records can wait in the device’s upload queue. My Details, stock requests and supervision forms can also have drafts that still need submission. Sync Center lists Pending school data separately from image coverage. Use Sync Everything and check what remains."
  },
  {
    "title": "12. Review a conflict",
    "body": "If another device changed a saved value, open Sync Center → Review conflicting edits. Select the record, read the local and cloud values and choose each conflict before Apply reviewed choices and retry. Cloud-only changes are kept; a newer edit can require another review. Keep browser data intact."
  },
  {
    "title": "13. Account and updates",
    "body": "Use Profile → Account Security for verification and supported login changes. In Help & About → About, use Check for updates and then Install update when ready. Save open form entries first; installing reloads the app and retains saved records and pending uploads."
  },
  {
    "title": "14. Backups and year end",
    "body": "In Setup → Backup & Restore, Export Backup (.json) covers core records; Create & download school archive includes school operational records and cloud files. Keep backups securely. For year end, review the class map and each pupil's decision, resolve pending sync work, then confirm the next year and Term 1. SchoolHub snapshots supported academic records before changing the active roster. Restore Year-End Backup is the emergency recovery tool."
  },
  {
    "title": "You’re ready",
    "body": "Use View to inspect a record and Edit → Update to change it. Read pending-save and error messages before retrying. Help & FAQ answers common questions; the Complete user guide gives the longer school workflow."
  }
];
}

function tourSlidesForTeacher() {
  return [
  {
    "title": "Welcome, Teacher",
    "body": "Your workspace follows your assigned classes and subjects. Replay this tour through Profile → Help → Show Guided Tour. The Complete user guide is available there too."
  },
  {
    "title": "1. Install SchoolHub",
    "body": "Open SchoolHub online. On Sign in or Sign up, choose Install SchoolHub on this device. You can also use the installation banner or browser menu. Inside the workspace, Help & About → Install SchoolHub provides guidance. Installation is optional; sign in or choose the Guest trial next."
  },
  {
    "title": "2. Verify, join and get approved",
    "body": "Verify your email if prompted, join with the school code and wait for Head Teacher approval and assignments. Keep using your approved account. Ask the Head Teacher to check missing class, subject or Staff links."
  },
  {
    "title": "3. Your pupils",
    "body": "Choose one of your assigned classes before Search. Teachers do not have an All classes option. Excel export and Print use the chosen class and search text. Your pupil summary is a pie with Male, Female, Sex not set and Total for accessible current pupils."
  },
  {
    "title": "4. Onboarding",
    "body": "Under Students → Onboarding, use Add Student, Bulk add or Excel template. Bulk lines use Full name, Sex, optional Student ID. For a spreadsheet, download the template, fill it in, import and review before saving. Expand and Close keep each method separate."
  },
  {
    "title": "5. Attendance by date",
    "body": "Choose your class and date, mark the pupils and save. Present + Late (day) and Absent (day) count that date’s displayed marks, not the whole term. Swipe sideways inside tables; the first column stays narrow and visible."
  },
  {
    "title": "6. Grades, remarks and reports",
    "body": "Use assigned teaching subjects to enter scores and save. Export your subject results from Grades. Only the Head Teacher and assigned class/form teachers add class remarks and print complete parent reports. Nursery/KG remarks also offer brief optional observations for communication, participation and independence. Primary and JHS need six complete subjects for an aggregate; Nursery/KG needs every subject selected for its class."
  },
  {
    "title": "7. My Details and account security",
    "body": "Profile → My Details edits your linked Staff details. An offline draft still needs Save My Details after reconnecting. Profile → Account Security handles verification and supported login changes online. Your contact email and login email are separate."
  },
  {
    "title": "8. Stock requests and feedback",
    "body": "In Stores → My Requests, Save draft & add another keeps separate stock-request drafts. Reconnect and send each request. Weekly Supervision shows feedback linked to your Staff record; the Head Teacher records and edits the checks."
  },
  {
    "title": "9. Saved edits and drafts",
    "body": "After loading a verified workspace online, supported pupil, attendance, grade and remark saves can remain pending on this device. Up to date does not submit an unsent form draft. Keep browser data intact until uploads and submissions are confirmed."
  },
  {
    "title": "10. Sync and conflicting marks",
    "body": "Open Settings → Sync Center → Sync Everything and read Pending school data. In Review conflicting edits, select a pending attendance, grade or remark record, compare both versions and choose each conflict before retrying. Different pupils’ changes can merge; different marks for the same pupil need review."
  },
  {
    "title": "11. Notifications and updates",
    "body": "Use the header bell for saved notices. Settings → Messages & Push → This device enables supported push alerts; allow notifications when asked. Help & About → About provides Check for updates and Install update. Save open form entries before installing."
  },
  {
    "title": "You’re ready",
    "body": "Head Teachers manage school setup, staff administration, teacher assignments and school financial changes. Use Help & FAQ or the Complete user guide when you need detailed steps."
  }
];
}

function tourSlidesForGuest() {
  return [
  {
    "title": "Welcome",
    "body": "Guest mode is a 7-day trial with data on this device. Use sample records to explore SchoolHub. Profile → Help contains this tour, Help & FAQ and the Complete user guide."
  },
  {
    "title": "1. Install SchoolHub",
    "body": "Open SchoolHub online. On Sign in or Sign up, choose Install SchoolHub on this device. You can also use the installation banner or browser menu. Inside the workspace, Help & About → Install SchoolHub provides guidance. Installation is optional; sign in or choose the Guest trial next."
  },
  {
    "title": "2. Prepare trial records",
    "body": "Use Setup, then prepare staff, classes and subjects. In Students → Onboarding, try Add Student, Bulk add or Excel template. A student bulk line contains Full name, Sex, optional Student ID."
  },
  {
    "title": "3. Search and explore",
    "body": "Choose a class and use Search. Excel export and Print follow the selection. Explore attendance by date, grades, remarks and report cards with sample data."
  },
  {
    "title": "4. Keep a backup",
    "body": "Export core records through Setup → Backup & Restore before clearing browser data or changing devices. Guest records are not a shared cloud school; cloud sync, messages and push require the appropriate signed-in account."
  },
  {
    "title": "5. Create or join a school",
    "body": "Sign up online and verify your email when requested. A Head Teacher registers a school; a Teacher joins with its code and waits for approval and assignments."
  },
  {
    "title": "You’re ready",
    "body": "Use Help & FAQ for quick answers or open the Complete user guide for the full workflow. A trial backup contains core records, not every cloud service or image."
  }
];
}

function getTourSlides() {
  if (FIREBASE_ENABLED && currentRole === 'headteacher') return tourSlidesForHeadTeacher();
  if (FIREBASE_ENABLED && currentRole === 'teacher') return tourSlidesForTeacher();
  return tourSlidesForGuest();
}

function renderTourSlide() {
  const slides = getTourSlides();
  const slide = slides[tourIndex];
  document.getElementById('tourTitle').textContent = slide.title;
  document.getElementById('tourBody').textContent = slide.body;
  document.getElementById('tourDots').innerHTML = slides.map((s, i) =>
    `<span class="tour-dot${i === tourIndex ? ' active' : ''}"></span>`
  ).join('');
  document.getElementById('tourBackBtn').classList.toggle('hidden', tourIndex === 0);
  document.getElementById('tourNextBtn').textContent = tourIndex === slides.length - 1 ? 'Done' : 'Next';
}

function showTour() {
  tourIndex = 0;
  renderTourSlide();
  document.getElementById('tourOverlay').classList.remove('hidden');
}
function hideTour() {
  document.getElementById('tourOverlay').classList.add('hidden');
  localStorage.setItem(TOUR_SEEN_KEY, '1');
}

document.getElementById('tourNextBtn').addEventListener('click', () => {
  const slides = getTourSlides();
  if (tourIndex >= slides.length - 1) { hideTour(); return; }
  tourIndex++;
  renderTourSlide();
});
document.getElementById('tourBackBtn').addEventListener('click', () => {
  if (tourIndex > 0) { tourIndex--; renderTourSlide(); }
});
document.getElementById('tourSkipBtn').addEventListener('click', hideTour);

function currentWelcomeName() {
  // Prefer the signed-in user's linked Staff record.
  const linkedStaff = getStaffForUserUid(currentUid)
    || getStaffById(currentUserData && currentUserData.staffId);
  const staffName = String(linkedStaff && linkedStaff.name || '').trim();
  if (staffName) return staffName;

  const accountName = String(currentUserData && (currentUserData.displayName || currentUserData.name) || '').trim();
  if (accountName) return accountName;

  return '';
}

function renderHome() {
  // During a new authenticated session, show only neutral identity/status
  // information. Never expose the previous school's cached records while
  // cloud data is being loaded, but also do not make the welcome screen wait
  // for the complete Firestore synchronization.
  if (FIREBASE_ENABLED && !sessionDataReady) {
    const displayName = currentWelcomeName();
    document.getElementById('welcomeHeading').textContent = displayName
      ? `Welcome back, ${displayName}` : 'Welcome back';
    document.getElementById('welcomeSubtext').textContent = 'Your school workspace is loading in the background…';
    document.getElementById('statsSummary').innerHTML = '<span>LOADING SCHOOL DATA…</span>';
    const qa = document.getElementById('quickAccessList');
    if (qa) qa.innerHTML = '<div class="empty">Preparing your school workspace…</div>';
    return;
  }
  const settings = DB.get(KEYS.settings, {});
  const displayName = currentWelcomeName();
  document.getElementById('welcomeHeading').textContent = displayName
    ? `Welcome back, ${displayName}`
    : 'Welcome back';
  document.getElementById('welcomeSubtext').textContent = (settings.currentTerm && settings.currentYear)
    ? `Here's what's happening in ${settings.currentTerm}, ${settings.currentYear}.`
    : "Here's what's happening with your classes.";

  const totalStudents = (isTeacher()?getAccessibleStudents():DB.get(KEYS.students, [])).length;
  const totalClasses = DB.get(KEYS.classes, []).filter(c=>!isTeacher()||canAccessClass(c.id)).length;
  const totalStaff = DB.get(KEYS.staff, []).length;
  document.getElementById('statsSummary').innerHTML =
    `<span>TOTAL STUDENTS: ${totalStudents}</span><span class="stats-dot">•</span>`
    + `<span>CLASSES: ${totalClasses}</span><span class="stats-dot">•</span>`
    + `<span id="homePersonnelCount">${isTeacher()?'TEACHERS: …':'STAFF: '+totalStaff}</span>`;
  if(isTeacher())refreshTeacherHomeCount();

  renderQuickAccessList();

  if (!localStorage.getItem(TOUR_SEEN_KEY)) showTour();
}

async function refreshTeacherHomeCount(){
 const session=sessionGeneration,user=currentUid,school=currentSchoolId;
 const key='schoolhub_teacher_count_'+school+'_'+user;
 const el=document.getElementById('homePersonnelCount');
 try{const result=await safetyCall('getTeacherHomeSummary',{});if(!isCurrentSession(session,user,school)||!isTeacher())return;localStorage.setItem(key,JSON.stringify(result));if(el?.isConnected)el.textContent='TEACHERS: '+result.teachers;}
 catch(e){if(isCurrentSession(session,user,school)&&el?.isConnected){const cached=JSON.parse(localStorage.getItem(key)||'null');el.textContent=cached?'TEACHERS: '+cached.teachers+' (last synced)':'TEACHERS: unavailable';}}
}

/* ---------- Profile menu ---------- */
function refreshProfileMenu() {
  document.getElementById('profileAccountSecurityBtn')?.classList.toggle('hidden', !FIREBASE_ENABLED || !currentUid || currentStatus !== 'active');
  if(sessionDataReady&&typeof maybeOpenAccountSecurity==='function')maybeOpenAccountSecurity();
  updateNotificationBadge();
  if (!document.getElementById('notificationCenterDialog')?.classList.contains('hidden')) renderNotificationCenter();
  const activeTeacher = isTeacher() && currentStatus === 'active';
  document.getElementById('profileMyDetailsBtn')?.classList.toggle('hidden', !activeTeacher);
  const setupLink = document.getElementById('profileSetupLink');
  if (setupLink) { setupLink.textContent='School Setup'; setupLink.classList.toggle('hidden',isTeacher()); }
  document.getElementById('profileMailBtn')?.classList.toggle('hidden', !isHeadTeacher());
  const billingLink = document.getElementById('profileBillingBtn');
  if (billingLink) billingLink.classList.toggle('hidden', !isHeadTeacher());
  const settings = DB.get(KEYS.settings, {});
  document.getElementById('profileSchoolName').textContent = settings.schoolName || 'School name not set';
  document.getElementById('profileTermYear').textContent = (settings.currentTerm && settings.currentYear)
    ? `${settings.currentTerm} · ${settings.currentYear}` : 'Term not set';

  const accountLine = document.getElementById('profileAccountLine');
  const logoutBtn = document.getElementById('logoutBtn');
  const loginBtn = document.getElementById('profileLoginBtn');
  const roleLabel = currentRole === 'headteacher' ? 'Head Teacher' : currentRole === 'teacher' ? 'Teacher' : '';
  if (!FIREBASE_ENABLED) {
    accountLine.textContent = 'Accounts not set up';
    logoutBtn.classList.add('hidden');
    loginBtn.classList.add('hidden');
  } else if (currentSchoolId && firebase.auth().currentUser) {
    accountLine.textContent = `${firebase.auth().currentUser.email} (${roleLabel})`;
    logoutBtn.classList.remove('hidden');
    loginBtn.classList.add('hidden');
  } else {
    accountLine.textContent = `Guest trial: ${Math.ceil(guestTrialRemaining() / 86400000)} days left — data saved on this device`;
    logoutBtn.classList.add('hidden');
    loginBtn.classList.remove('hidden');
  }
}

// Lets a guest-mode user return to the sign-in screen — without this,
// choosing "Continue without an account" was a one-way trip with no
// way back to logging in.
document.getElementById('profileLoginBtn').addEventListener('click', () => {
  localStorage.removeItem(GUEST_MODE_KEY);
  document.getElementById('profileDropdown').classList.add('hidden');
  authMode = 'login';
  renderAuthForm();
  showAuthGate();
});

document.getElementById('profileBtn').addEventListener('click', e => {
  e.stopPropagation();
  refreshProfileMenu();
  document.getElementById('profileDropdown').classList.toggle('hidden');
  document.getElementById('profileBtn').setAttribute('aria-expanded',String(!document.getElementById('profileDropdown').classList.contains('hidden')));
});
document.getElementById('profileSettingsBtn').addEventListener('click',()=>{document.getElementById('profileDropdown').classList.add('hidden');showView('app-settings');});
const SHOW_ACTION_LABELS_KEY = 'schoolhub_show_action_labels_v1';
const showActionLabelsSetting = document.getElementById('showActionLabelsSetting');
if (showActionLabelsSetting) {
  try { showActionLabelsSetting.checked = localStorage.getItem(SHOW_ACTION_LABELS_KEY) === 'true'; } catch (_) {}
  const applyActionLabels = () => document.getElementById('app')?.classList.toggle('show-action-labels', showActionLabelsSetting.checked);
  applyActionLabels();
  showActionLabelsSetting.addEventListener('change', () => {
    applyActionLabels();
    try { localStorage.setItem(SHOW_ACTION_LABELS_KEY, String(showActionLabelsSetting.checked)); } catch (_) {}
  });
}
document.getElementById('profileMailBtn').addEventListener('click',()=>showView('outgoing-mail'));
document.getElementById('profileHelpBtn').addEventListener('click',()=>{document.getElementById('profileDropdown').classList.add('hidden');showView('help-about');});

document.getElementById('profileSetupLink').addEventListener('click', () => {
  document.getElementById('profileDropdown').classList.add('hidden');
  showView(isTeacher() ? 'home' : 'setup');
});
document.getElementById('profileTourBtn').addEventListener('click', () => {
  document.getElementById('profileDropdown').classList.add('hidden');
  showTour();
});

// Personal details stay in this dialog only, outside the shared staff cache.
async function openMyStaffProfile(){
  document.getElementById('profileDropdown').classList.add('hidden');
  if(!isTeacher() || currentStatus!=='active')return;
  document.getElementById('myStaffProfileDialog')?.remove();
  const dialog=document.createElement('dialog');dialog.id='myStaffProfileDialog';dialog.className='my-staff-profile';
  dialog.setAttribute('aria-labelledby','myStaffProfileTitle');
  dialog.innerHTML='<h2 id="myStaffProfileTitle">My Details</h2><p class="hint">Your personal details are shared with your Head Teacher. Updating your contact email does not change your login email.</p><p role="status" id="myStaffProfileStatus">Loading your attached Staff record…</p><form id="myStaffProfileForm" class="stack"></form><button type="button" id="myStaffProfileClose" class="btn-secondary" data-dismiss-ui>Close</button>';
  document.body.append(dialog);dialog.showModal();
  dialog.addEventListener('close',()=>dialog.remove());
  dialog.querySelector('#myStaffProfileClose').onclick=()=>dialog.close();
  const token=sessionGeneration,userId=currentUid,schoolId=currentSchoolId;
  const valid=()=>dialog.isConnected&&isCurrentSession(token,userId,schoolId);
  const status=dialog.querySelector('#myStaffProfileStatus'),form=dialog.querySelector('form');
  const fields=[['name','Full name','text'],['sex','Sex','select'],['dob','Date of birth','date'],['registeredNo','Registered No.','text'],['licenseNo','License No.','text'],['emisNo','EMIS No.','text'],['ssnitNo','SSNIT No.','text'],['ghanaCardId','Ghana Card ID','text'],['academicQualification','Academic qualification','qualification'],['professionalQualification','Professional qualification','qualification'],['bankBranch','Bank and branch','text'],['bankAccount','Bank account','text'],['phone','Phone','tel'],['email','Contact email','email']];
  try{
    let draft=SchoolHubDrafts.read('my-details',userId,schoolId),loaded;
    if(navigator.onLine===false||offlineAuthenticatedMode){
      if(!draft)throw Error('Connect once to open My Details and save a draft.');
      loaded={staffRecordId:draft.staffRecordId,profile:{...draft.base}};
    }else{loaded=await safetyCall('getMyStaffProfile',{});if(!valid())return;if(draft&&draft.staffRecordId!==loaded.staffRecordId)throw Error('Your Staff link changed. Keep the old draft and contact your Head Teacher before submitting.');}
    let original={...loaded.profile};if(draft)original={...original,...draft.base};
    form.innerHTML=fields.map(([key,label,type])=>`<label>${label}${type==='qualification'?`<select name="${key}"><option value="">Select ${label}</option>${StaffQualifications.options(key).map(([value,text])=>`<option value="${escapeHtml(value)}">${escapeHtml(text)}</option>`).join('')}</select>`:type==='select'?`<select name="${key}"><option value="">Select</option><option value="M">Male</option><option value="F">Female</option></select>`:`<input name="${key}" type="${type}" maxlength="250" ${key==='name'?'required':''}>`}</label>`).join('')+'<p class="hint">School-managed details (read only)</p>'+[['staffId','Staff ID'],['role','Role'],['rank','Rank / Grade'],['notionalDate','Notional date'],['substantiveDate','Substantive date']].map(([key,label])=>`<label>${label}<input data-school-field="${key}" readonly></label>`).join('')+'<button class="btn-primary" type="submit">Save My Details</button>';
    const populate=()=>{fields.forEach(([key])=>{const control=form.elements.namedItem(key),value=loaded.profile[key]||'';control.querySelectorAll?.('[data-legacy]').forEach(option=>option.remove());if(StaffQualifications.choices[key]&&value&&!StaffQualifications.valid(key,value)){const option=document.createElement('option');option.value=value;option.textContent='Existing value: '+value+' (choose a listed qualification to correct it)';option.dataset.legacy='true';control.append(option);}control.value=value;});form.querySelectorAll('[data-school-field]').forEach(input=>{input.value=loaded.profile[input.dataset.schoolField]||'';});};
    populate();if(draft)fields.forEach(([key])=>{if(Object.hasOwn(draft.values,key))form.elements.namedItem(key).value=draft.values[key];});
    const saveDraft=()=>{if(!valid())return;const values=Object.fromEntries(fields.map(([key])=>[key,form.elements.namedItem(key).value]));draft=SchoolHubDrafts.write('my-details',userId,schoolId,{values,base:original,staffRecordId:loaded.staffRecordId});status.textContent='Draft saved on this device. Connect and press Save My Details to submit it.';};
    form.addEventListener('input',()=>{try{saveDraft();}catch(error){status.textContent='Draft could not be saved on this device. Keep this form open. '+error.message;}});
    const draftBtn=document.createElement('button');draftBtn.type='button';draftBtn.textContent='Save draft on this device';draftBtn.className='btn-secondary';draftBtn.onclick=()=>{try{saveDraft();}catch(error){status.textContent=error.message;}};form.append(draftBtn);
    const discardBtn=document.createElement('button');discardBtn.type='button';discardBtn.textContent='Discard draft';discardBtn.className='btn-secondary';discardBtn.onclick=()=>{SchoolHubDrafts.remove('my-details',userId,schoolId);draft=null;populate();original={...loaded.profile};status.textContent='Draft discarded.';};form.append(discardBtn);
    status.textContent=draft?'Draft restored from this device. It has not been submitted.':'You can edit your personal details below.';
    form.onsubmit=async event=>{
      event.preventDefault();if(!valid())return;
      const changes={},base={};fields.forEach(([key])=>{const raw=form.elements.namedItem(key).value;const value=StaffQualifications.choices[key]&&raw===(loaded.profile[key]||'')?raw:raw.trim();if(value!==(loaded.profile[key]||'')){changes[key]=value;base[key]=original[key]||'';}});
      if(!Object.keys(changes).length){status.textContent='No changes to save.';return;}
      try{saveDraft();}catch(error){status.textContent='Could not save the draft. '+error.message;return;}if(navigator.onLine===false||offlineAuthenticatedMode){status.textContent='Draft saved on this device. Reconnect and verify your account before submitting.';return;}
      const slow=setTimeout(()=>{if(valid())status.textContent='Confirmation is taking longer. Your draft is saved here; keep this form open until the request finishes.';},25000);
      const button=form.querySelector('[type="submit"]');Array.from(form.elements).forEach(input=>input.disabled=true);status.textContent='Saving…';
      try{const result=await safetyCall('updateMyStaffProfile',{staffRecordId:loaded.staffRecordId,changes,base});if(!valid())return;loaded=result;original={...loaded.profile};SchoolHubDrafts.remove('my-details',userId,schoolId);draft=null;populate();status.textContent='Confirmed by the server. Your details have been updated. Your Head Teacher will see them after syncing.';}
      catch(error){if(valid())status.textContent=error.message||'Could not save. Your entries are still here; reconnect and retry.';}
      finally{clearTimeout(slow);if(valid()){Array.from(form.elements).forEach(input=>input.disabled=false);status.scrollIntoView({block:'nearest'});}}
    };
  }catch(error){if(valid())status.textContent=error.message||'Unable to load your details.';}
}
document.getElementById('profileMyDetailsBtn')?.addEventListener('click',openMyStaffProfile);

// About dialog / version information. Keeping the version visible in-app
// makes PWA/service-worker troubleshooting possible without relying on
// browser developer tools.
function showAboutDialog() {
  const dialog = document.getElementById('aboutDialog');
  if (!dialog) return;
  document.getElementById('aboutVersion').textContent = APP_VERSION;
  document.getElementById('aboutDeveloper').textContent = 'Abdul-Latif Ahmed';
  const browserStatus = document.getElementById('aboutBrowserStatus');
  const swStatus = document.getElementById('aboutSwStatus');
  if (browserStatus) browserStatus.textContent = /SamsungBrowser/i.test(navigator.userAgent) ? 'Samsung Internet' : /Chrome/i.test(navigator.userAgent) ? 'Chrome' : 'Other';
  if (swStatus) {
    if (!('serviceWorker' in navigator)) swStatus.textContent = 'Unavailable';
    else navigator.serviceWorker.getRegistration('./').then(async r => {
      const shell = r?.active ? await readSchoolHubShellStatus(r) : null;
      swStatus.textContent = shell && !shell.unavailable
        ? `Active v${shell.version} · ${shell.cached}/${shell.expected} required files cached`
        : r ? (r.active ? 'Active · offline files not verified' : r.installing ? 'Installing' : r.waiting ? 'Waiting' : 'Registered') : 'Not registered';
    }).catch(() => { swStatus.textContent = 'Unavailable'; });
  }
  dialog.classList.remove('hidden');
  if (typeof window !== 'undefined') window.SchoolHubUpdates?.refresh();
}

function hideAboutDialog() {
  const dialog = document.getElementById('aboutDialog');
  if (dialog) dialog.classList.add('hidden');
}


/* ---------- v31 Sync Center + System Health ---------- */
function formatSyncTime(raw) {
  if (!raw) return 'Never';
  const n = Number(raw);
  if (!Number.isFinite(n)) return 'Unknown';
  try { return new Date(n).toLocaleString(); } catch (e) { return 'Unknown'; }
}

function setStatusRow(id, state, text) {
  const el = document.getElementById(id);
  if (!el) return;
  el.className = `health-status ${state || ''}`.trim();
  el.textContent = text || '';
}

async function getLocalStorageUsageBytes() {
  try {
    let chars = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) || '';
      chars += k.length + String(localStorage.getItem(k) || '').length;
    }
    return chars * 2;
  } catch (e) { return null; }
}

async function getStorageQuotaInfo() {
  try {
    if (!navigator.storage || !navigator.storage.estimate) return null;
    return await navigator.storage.estimate();
  } catch (e) { return null; }
}

function bytesToText(bytes) {
  if (bytes == null || !Number.isFinite(Number(bytes))) return 'Unknown';
  const n = Number(bytes);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function countCachedInventoryItems(inventory) {
  if (!Array.isArray(inventory) || !inventory.length) return 0;
  let count = 0;
  for (const item of inventory) {
    if (!item || !item.kind || !item.id) continue;
    const rec = await getCachedImageRecordAsync(imageCacheKey(item.kind, item.id));
    if (rec && rec.dataUrl) count++;
  }
  return count;
}

function withUiTimeout(promise, milliseconds, message) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => setTimeout(() => reject(new Error(message || 'Operation timed out.')), milliseconds))
  ]);
}

function renderPendingSyncData() {
  const el = document.getElementById('syncPendingData');
  if (!el) return;
  if (!currentUid || !currentSchoolId || currentStatus !== 'active') {
    el.textContent = 'Sign in to view pending school data.';
    renderPendingSyncItems([]);
    if (typeof window !== 'undefined') window.SchoolHubConflictReview?.refresh();
    return;
  }
  const names = {settings:'School setup',classes:'Classes',subjects:'Subjects',students:'Students',staff:'Staff',grades:'Grades',attendance:'Pupil attendance',teacherAttendance:'Teacher attendance',schoolCalendar:'School calendar',remarks:'Remarks'};
  const lines = [];
  const pendingItems = [];
  for (const match of syncableFields()) {
    const ids = dirtyIdsFor(match.key);
    if (!ids.length) continue;
    lines.push((names[match.field] || match.field) + ': ' + ids.length + ' pending');
    const allowed = isHeadTeacher() ? null : classIdsForCloudSync();
    const classes = DB.get(KEYS.classes, []);
    for (const id of ids) {
      let label = 'Record ' + id;
      let restricted = false;
      if (['attendance','grades','remarks'].includes(match.field)) {
        const parts = id.split('__'), classId = parts[0];
        if (allowed && !allowed.has(classId)) { label = 'Saved record needs renewed class access'; restricted = true; }
        const cls = classes.find(c => String(c.id) === classId);
        if (!restricted) label = (cls ? cls.name : classId) + ' · ' + parts.slice(1).join(' · ');
      } else if (match.field === 'teacherAttendance') {
        label = isHeadTeacher() ? id.split('__').join(' · ') : 'Saved record needs Head Teacher access';
        restricted = !isHeadTeacher();
      }
      pendingItems.push({field:match.field,key:match.key,id,label:restricted ? label : (names[match.field] || match.field) + ' · ' + label,restricted,since:syncPendingSince.get(match.key)?.[id] || 0});
      if (pendingItems.length <= 30) lines.push('  ' + label);
    }
    if (ids.length > 30) lines.push('  …and ' + (ids.length - 30) + ' more.');
    const failure = syncErrors.get(match.key);
    if (failure && typeof failure === 'object') lines.push('  Last error: ' + failure.message + (failure.code ? ' (' + failure.code + ')' : ''));
  }
  const operations = typeof operationsPendingCount === 'function' ? operationsPendingCount() : 0;
  if (operations) {
    lines.push('School operations: ' + operations + ' pending.');
    try { const error = typeof operationsQueueRead === 'function' ? operationsQueueRead().find(item => item.error)?.error : ''; if (error) lines.push('  Last error: ' + error); } catch (_) { lines.push('  Saved operations need recovery. Keep browser data intact.'); }
  }
  const fees = pendingFeeSyncState();
  if (fees.count) lines.push('School fees: ' + fees.count + ' pending.' + (fees.error ? '\n  Last error: ' + fees.error : ''));
  if(fees.error)lines.push('Open Fees & Receipts to review rejected fee requests. A missing fee-edit reason can be corrected and resubmitted there. Fee requests are separate from the conflicting-edits list below.');
  el.textContent = lines.length ? lines.join('\n') + '\nSaved edits are retained. Pending uploads are not necessarily conflicts. Review each error in its own section; retrying does not overwrite conflicting cloud records.' : 'No pending school data edits on this device.';
  renderPendingSyncItems(pendingItems, operations, fees);
  if (typeof window !== 'undefined') window.SchoolHubConflictReview?.refresh();
}

let syncPendingRenderVersion = 0;
let syncCenterUploadRunning = false;
const SYNC_PENDING_ALERT_MS = 2 * 60 * 1000;
let syncPendingOnlineContext = '', syncPendingOnlineSince = 0, syncPendingRefreshTimer = null;
function resetSyncPendingOnlineClock() { syncPendingOnlineContext = ''; syncPendingOnlineSince = 0; }
window.addEventListener?.('online', resetSyncPendingOnlineClock);
window.addEventListener?.('offline', resetSyncPendingOnlineClock);
document.addEventListener?.('visibilitychange', resetSyncPendingOnlineClock);
function syncPendingOnlineStart(uid, schoolId) {
  if (!uid || !schoolId || currentStatus !== 'active' || !sessionReady || !sessionDataReady || offlineAuthenticatedMode || navigator.onLine === false || document.visibilityState === 'hidden') {
    resetSyncPendingOnlineClock(); return 0;
  }
  const context = JSON.stringify([sessionGeneration, uid, schoolId]);
  if (context !== syncPendingOnlineContext) { syncPendingOnlineContext = context; syncPendingOnlineSince = Date.now(); }
  return syncPendingOnlineSince;
}
function syncPendingAgeText(since, now = Date.now()) {
  if (!Number.isFinite(Number(since)) || Number(since) <= 0 || Number(since) > now) return '';
  const seconds = Math.max(0, Math.floor((now - Number(since)) / 1000));
  if (seconds < 60) return `saved ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `saved ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `saved ${hours}h ago` : `saved ${Math.floor(hours / 24)}d ago`;
}
function syncPendingNeedsAlert(since, onlineSince, now = Date.now()) {
  return !!onlineSince && now - Math.max(Number(since) > 0 ? Number(since) : 0, onlineSince) >= SYNC_PENDING_ALERT_MS;
}
function syncPendingAlertKey(uid, schoolId) { return 'schoolhub_pending_alerts_v1_' + schoolId + '_' + uid; }
function readSyncPendingAlerts(uid, schoolId) {
  if (!uid || !schoolId) return new Map();
  try {
    const entries = JSON.parse(localStorage.getItem(syncPendingAlertKey(uid, schoolId)) || '[]');
    return new Map(Array.isArray(entries) ? entries.filter(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string') : []);
  } catch (_) { return new Map(); }
}
function syncItemAction(row, label, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn-secondary sync-item-action';
  button.textContent = label;
  button.disabled = syncCenterUploadRunning;
  button.onclick = action;
  row.append(button);
}
function openSyncReviewForItem(item) {
  const review = window.SchoolHubConflictReview;
  const select = document.getElementById('syncReviewSelect');
  if (!review || !select) return;
  review.refresh();
  const target = item.field === 'settings' ? '__profile__' : item.id;
  const option = Array.from(select.options).find(option => {
    try { const value = JSON.parse(option.value); return value.field === item.field && value.key === target && value.rawKey === item.key; }
    catch (_) { return false; }
  });
  if (!option) { document.getElementById('syncReviewStatus').textContent = 'This record is not available for review with your current access.'; return; }
  select.value = option.value;
  document.getElementById('syncReviewHeading')?.scrollIntoView?.({block:'start',behavior:'smooth'});
  review.open();
}
async function renderPendingSyncItems(items, operations = 0, fees = {count:0,error:''}) {
  const list = document.getElementById('syncPendingItems');
  const summary = document.getElementById('syncPendingSummary');
  if (!list || !summary || typeof document.createElement !== 'function') return;
  const version = ++syncPendingRenderVersion;
  const uid = currentUid, schoolId = currentSchoolId;
  const generation = sessionGeneration;
  let jobs = [];
  try { jobs = await window.SchoolHubSyncQueue?.all('jobs') || []; } catch (_) { /* The local dirty list remains authoritative. */ }
  if (version !== syncPendingRenderVersion || uid !== currentUid || schoolId !== currentSchoolId || generation !== sessionGeneration) return;
  const byRecord = new Map();
  for (const job of jobs) if (job.uid === uid && job.schoolId === schoolId && job.rawKey) {
    for (const id of Object.keys(job.sentValues || {})) {
      const key=job.field+':'+job.rawKey+':'+id;
      if(job.kind!=='upsert'||!byRecord.has(key))byRecord.set(key,job);
    }
  }
  const listed=new Set(items.map(item=>item.field+':'+item.key+':'+item.id));
  const legacy=jobs.filter(job=>job.uid===uid&&job.schoolId===schoolId&&job.kind==='upsert'
    && (String(job.id).includes('::legacy-review::')||!Object.keys(job.sentValues||{}).some(id=>listed.has(job.field+':'+job.rawKey+':'+id))));
  const total = items.length + operations + fees.count + legacy.length;
  const now = Date.now();
  const onlineSince = syncPendingOnlineStart(uid, schoolId);
  const alerted = readSyncPendingAlerts(uid, schoolId);
  const pendingTokens = new Set();
  let alertsChanged = false;
  const alertFor = (token, since) => {
    pendingTokens.add(token);
    const savedSince = Number(since) > 0 ? Number(since) : 0;
    if (alerted.get(token) === savedSince) return true;
    if (!syncPendingNeedsAlert(savedSince, onlineSince, now)) return false;
    alerted.set(token, savedSince);
    alertsChanged = true;
    return true;
  };
  let stalledCount = 0;
  summary.textContent = !uid || !schoolId ? 'Sign in to view pending school data.' : total ? `${total} saved item${total === 1 ? '' : 's'} awaiting cloud confirmation.` : 'No pending school data edits on this device.';
  list.replaceChildren();
  const technical=document.getElementById('syncPendingData');
  if(technical&&legacy.length)technical.textContent += `\n${legacy.length} older saved record(s) exist only in the browser background queue. Keep browser data intact and request recovery review before clearing this device.`;
  for (const item of items) pendingTokens.add(JSON.stringify(['school', item.key, item.id]));
  for (const item of items.slice(0, 100)) {
    const row = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = item.label;
    const state = document.createElement('span');
    const job = byRecord.get(item.field + ':' + item.key + ':' + item.id);
    const error = job?.error;
    const fieldError = syncErrors.get(item.key);
    const stalled = alertFor(JSON.stringify(['school', item.key, item.id]), item.since);
    if (stalled) stalledCount++;
    const age = syncPendingAgeText(item.since, now);
    state.textContent = (item.restricted ? 'Needs access review' : error ? 'Failed — ' + error : fieldError ? 'Area upload failed — see technical details' : syncCenterUploadRunning ? 'Uploading · awaiting cloud confirmation' : stalled ? 'Still pending after reconnect' : 'Saved on this device · waiting to upload') + (age ? ' · ' + age : '');
    state.className = 'sync-item-state' + (error || fieldError || item.restricted ? ' sync-item-error' : stalled ? ' sync-item-warn' : '');
    row.append(title, state);
    if (item.restricted) {
      const hint = document.createElement('small'); hint.textContent = 'Ask the Head Teacher to check your class assignment.'; row.append(hint);
    } else if (error || fieldError || stalled) {
      if ((error || fieldError) && ['settings','grades','attendance','teacherAttendance','remarks'].includes(item.field)) syncItemAction(row, 'Compare with cloud', () => openSyncReviewForItem(item));
      else syncItemAction(row, 'Retry saved data', () => runSyncCenterSync({dataOnly:true}));
    }
    list.append(row);
  }
  if (items.length > 100) { const more = document.createElement('li'); more.textContent = `${items.length - 100} more saved records. See Technical details.`; list.append(more); }
  for(const job of legacy.slice(0,100)){
    const row=document.createElement('li');
    const title=document.createElement('strong');title.textContent='Older saved '+String(job.field||'school')+' record';
    const state=document.createElement('span');state.className='sync-item-state sync-item-error';
    state.textContent='Needs recovery review. This browser copy has been retained; do not clear site data.';
    row.append(title,state);list.append(row);
  }
  let operationEntries = [], feeEntries = [];
  try { if (operations && typeof operationsQueueRead === 'function') operationEntries = operationsQueueRead(); } catch (_) { /* Show recovery status below. */ }
  try { if (fees.count) feeEntries = JSON.parse(localStorage.getItem('schoolhub_fee_queue_' + schoolId + '_' + uid) || '[]'); } catch (_) { /* Show recovery status below. */ }
  for (const [label, count, entries, fallbackError] of [['School operations', operations, operationEntries, 'Saved operations need recovery.'], ['School fees', fees.count, feeEntries, fees.error]]) {
    if (!count) continue;
    if (!Array.isArray(entries) || entries.length !== count) entries = [];
    if (!entries.length) entries = [{error:fallbackError || '',request:{}}];
    for (const [index, entry] of entries.entries()) {
      const token = JSON.stringify([label, entry.request?.requestId || index]);
      pendingTokens.add(token);
      if (index >= 100) continue;
      const row = document.createElement('li');
      const request = entry.request || {};
      const shortId = String(request.requestId || '').slice(0, 12);
      const stalled = alertFor(token, entry.queuedAt);
      if (stalled) stalledCount++;
      const age = syncPendingAgeText(entry.queuedAt, now);
      row.textContent = `${label}${request.action ? ' · ' + request.action : ''}${shortId ? ' · ' + shortId : ''} · ${entry.error ? 'Failed — ' + entry.error : syncCenterUploadRunning ? 'Uploading · awaiting cloud confirmation' : stalled ? 'Still pending after reconnect' : 'Saved on this device · waiting to upload'}${age ? ' · ' + age : ''}`;
      if (entry.error || stalled) syncItemAction(row, label === 'School fees' ? 'Open Fees & Receipts' : 'Open Stores & Assets', () => { hideSyncCenter(); showView(label === 'School fees' ? 'fees' : 'operations'); });
      list.append(row);
    }
  }
  for (const token of alerted.keys()) if (!pendingTokens.has(token)) { alerted.delete(token); alertsChanged = true; }
  if (alertsChanged && uid && schoolId) {
    try { localStorage.setItem(syncPendingAlertKey(uid, schoolId), JSON.stringify([...alerted])); } catch (_) { /* Keep the alert visible for this session. */ }
  }
  const alert = document.getElementById('syncPendingAlert');
  if (alert) {
    alert.classList.toggle('hidden', !stalledCount);
    alert.textContent = stalledCount ? `${stalledCount} saved change${stalledCount === 1 ? ' has' : 's have'} waited more than 2 minutes after reconnection and still need${stalledCount === 1 ? 's' : ''} cloud confirmation. Review the highlighted item${stalledCount === 1 ? '' : 's'} below. Keep this device’s data until the cloud confirms it.` : '';
  }
}

function setSyncProgress(step, state, summary) {
  const list = document.getElementById('syncProgressSteps');
  const status = document.getElementById('syncProgressSummary');
  if (status) status.textContent = summary;
  if (!list?.children) return;
  for (let index = 0; index < list.children.length; index++) {
    const item = list.children[index];
    const finished = state === 'done' || state === 'error';
    const phase = finished ? index < step ? (state === 'error' && index === step - 1 ? 'error' : 'done') : state === 'error' && step === 0 && index === 0 ? 'error' : 'skipped'
      : index < step ? 'done' : index === step ? state : 'waiting';
    item.dataset.state = phase;
    item.setAttribute('aria-current', phase === 'running' ? 'step' : 'false');
  }
}
let syncProgressOwner = '';

function syncHistoryKey(uid = currentUid, school = currentSchoolId) {
  return uid && school ? 'schoolhub_sync_history_v1_' + school + '_' + uid : '';
}
function readSyncHistory(uid = currentUid, school = currentSchoolId) {
  const key = syncHistoryKey(uid, school);
  if (!key) return [];
  try {
    const rows = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(rows) ? rows.filter(row => row && Number.isFinite(row.at)).slice(0, 8) : [];
  } catch (_) { return []; }
}
function renderSyncHistory() {
  const summary = document.getElementById('syncHistorySummary');
  const list = document.getElementById('syncHistoryList');
  if (!summary || !list || typeof document.createElement !== 'function') return;
  list.replaceChildren();
  if (!currentUid || !currentSchoolId || currentStatus !== 'active') { summary.textContent = 'Sign in to view this device’s sync activity.'; return; }
  const rows = readSyncHistory();
  summary.textContent = rows.length ? `Latest attempt: ${rows[0].outcome} · ${new Date(rows[0].at).toLocaleString()}. Saved on this device only.` : 'No manual sync attempts recorded on this device yet.';
  for (const row of rows) {
    const item = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = `${row.mode} · ${row.outcome}`;
    const details = document.createElement('span');
    details.textContent = `${new Date(row.at).toLocaleString()}${Number.isFinite(row.durationSec) ? ` · Took ${row.durationSec}s` : ''} · Pending data ${row.started} → ${row.pending}${row.mode !== 'Saved data' ? ` · Images downloaded ${row.downloaded}, published ${row.published || 0}, failed ${row.failed}` : ''}${row.outcome === 'Stopped' && row.stage ? ` · Stopped at ${row.stage}` : ''}`;
    item.append(title, details);
    list.append(item);
  }
}
function recordSyncHistory(entry, uid = currentUid, school = currentSchoolId) {
  const key = syncHistoryKey(uid, school);
  if (!key || uid !== currentUid || school !== currentSchoolId) return;
  const row = {
    at: Date.now(),
    mode: ['Everything','Saved data','Images','Image recovery'].includes(entry.mode) ? entry.mode : 'Everything',
    outcome: ['Complete','Incomplete','Stopped'].includes(entry.outcome) ? entry.outcome : 'Stopped',
    started: Math.max(0, Number(entry.started) || 0), pending: Math.max(0, Number(entry.pending) || 0),
    downloaded: Math.max(0, Number(entry.downloaded) || 0), published: Math.max(0, Number(entry.published) || 0), failed: Math.max(0, Number(entry.failed) || 0),
    stage: String(entry.stage || '').slice(0, 40), durationSec: Math.max(0, Math.round(Number(entry.durationSec) || 0))
  };
  try { localStorage.setItem(key, JSON.stringify([row, ...readSyncHistory(uid, school)].slice(0, 8))); } catch (_) { /* Sync is unaffected when device storage is full. */ }
  renderSyncHistory();
}

async function updateSyncCenter() {
  const imageResult = arguments[0];
  if (typeof renderPendingSyncData === 'function') renderPendingSyncData();
  renderSyncHistory();
  const cloudEl = document.getElementById('syncCloudImages');
  const localEl = document.getElementById('syncLocalImages');
  const lastEl = document.getElementById('syncLastImage');
  const dataEl = document.getElementById('syncLastData');
  const stateEl = document.getElementById('syncOverallState');
  const detailEl = document.getElementById('syncDetail');
  if (!cloudEl) return;

  cloudEl.textContent = 'Checking…';
  localEl.textContent = 'Checking…';
  lastEl.textContent = getLastImageSyncText();
  dataEl.textContent = formatSyncTime(localStorage.getItem(LAST_SYNCED_KEY));
  stateEl.textContent = 'Checking cloud synchronization…';
  detailEl.textContent = '';

  const [deviceCount, storageBytes] = await Promise.all([
    getImageCacheCount().catch(() => null), getLocalStorageUsageBytes()
  ]);
  const deviceEl = document.getElementById('syncDeviceImages');
  const storageEl = document.getElementById('syncLocalStorage');
  if (deviceEl) deviceEl.textContent = deviceCount == null ? 'Unavailable' : String(deviceCount);
  if (storageEl) storageEl.textContent = bytesToText(storageBytes);

  if (!FIREBASE_ENABLED || !currentSchoolId) {
    cloudEl.textContent = '—';
    localEl.textContent = deviceCount == null ? '—' : String(deviceCount);
    stateEl.textContent = 'Offline / Guest mode';
    detailEl.textContent = 'Sign in to a school account to compare cloud and browser data.';
    return;
  }

  try {
    const knownCounts = Number.isFinite(imageResult?.total) && Number.isFinite(imageResult?.local);
    const inventory = knownCounts ? null : await withUiTimeout(getCloudImageInventory({ probeLegacy: false }), 10000, 'Image inventory check is taking too long. Core school data is still available.');
    const localCount = knownCounts ? imageResult.local : await countCachedInventoryItems(inventory);
    const cloudCount = knownCounts ? imageResult.total : inventory.length;
    cloudEl.textContent = String(cloudCount);
    localEl.textContent = String(localCount);
    lastEl.textContent = getLastImageSyncText();
    const missing = Math.max(0, cloudCount - localCount);
    if (missing > 0) {
      stateEl.textContent = `⚠ ${missing} image${missing === 1 ? '' : 's'} may need synchronization`;
      detailEl.textContent = 'Use Sync Images to download missing photos and signatures to this browser.';
    } else {
      stateEl.textContent = '✓ Image cache appears synchronized';
      detailEl.textContent = 'Cloud and local image counts match. This does not remove unrelated legacy cloud files.';
    }
  } catch (e) {
    stateEl.textContent = '⚠ Could not read cloud image inventory';
    detailEl.textContent = e && e.message ? e.message : String(e || 'Unknown error');
  }
}

async function showSyncCenter() {
  const dialog = document.getElementById('syncCenterDialog');
  if (!dialog) return;
  // Keep diagnostic dialogs mutually exclusive so About cannot reappear underneath.
  hideAboutDialog();
  dialog.classList.remove('hidden');
  const owner = JSON.stringify([sessionGeneration, currentUid, currentSchoolId]);
  if (syncProgressOwner !== owner) { syncProgressOwner = owner; setSyncProgress(0, 'waiting', 'Ready to check saved changes.'); }
  updateOfflineModeBanner();
  await updateSyncCenter();
  if (!syncPendingRefreshTimer) syncPendingRefreshTimer = setInterval(() => {
    if (dialog.classList.contains('hidden')) { clearInterval(syncPendingRefreshTimer); syncPendingRefreshTimer = null; return; }
    renderPendingSyncData();
  }, 15000);
}

function hideSyncCenter() {
  const dialog = document.getElementById('syncCenterDialog');
  if (dialog) dialog.classList.add('hidden');
  if (syncPendingRefreshTimer) { clearInterval(syncPendingRefreshTimer); syncPendingRefreshTimer = null; }
}

function renderImageSyncDiagnostics(result) {
  const el = document.getElementById('syncDiagnostics');
  if (!el) return;
  const details = result && Array.isArray(result.details) ? result.details : [];
  if (!details.length) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  const lines = details.map(d => {
    const label = `${d.kind || 'image'}:${d.id || ''}`;
    if (d.status === 'downloaded') return `✓ ${label} — downloaded${d.method ? ` via ${d.method}` : ''}`;
    if (d.status === 'already-local') return `✓ ${label} — already local`;
    if (d.status === 'skipped') return `⚠ ${label} — skipped${d.error ? `: ${d.error}` : ''}`;
    return `✗ ${label} — ${d.error || 'failed'}${d.attempts && d.attempts.length ? `\n   ${d.attempts.join('\n   ')}` : ''}`;
  });
  el.textContent = lines.join('\n');
  el.classList.remove('hidden');
}

function setSyncCenterActionsBusy(busy) {
  for (const id of ['syncCenterDataBtn', 'syncCenterSyncBtn', 'syncCenterImagesBtn', 'syncCenterRecoverBtn', 'syncCenterRefreshBtn']) {
    const button = document.getElementById(id);
    if (button) button.disabled = busy;
  }
}

async function runSyncCenterSync() {
  const dataOnly = arguments[0]?.dataOnly === true;
  const btn = document.getElementById(dataOnly ? 'syncCenterDataBtn' : 'syncCenterSyncBtn');
  const status = document.getElementById('syncCenterActionStatus');
  if (btn && btn.disabled) return;
  if (!FIREBASE_ENABLED || !currentSchoolId) {
    if (status) status.textContent = 'Sign in to a school account first.';
    return;
  }
  const token = sessionGeneration, uid = currentUid, school = currentSchoolId;
  syncProgressOwner = JSON.stringify([token, uid, school]);
  const current = () => isCurrentSession(token, uid, school);
  const verified = () => current() && sessionReady && sessionDataReady && currentStatus === 'active' && !offlineAuthenticatedMode;
  let historyOutcome = 'Stopped', historyStage = 'Account check', historyDownloaded = 0, historyFailed = 0;
  const attemptStartedAt = Date.now();
  let progressStep = 0, progressStartedAt = attemptStartedAt, progressBase = '', progressActive = true, lastElapsedNotice = 0;
  const showRunningStep = (step, message) => {
    progressStep = step; progressStartedAt = Date.now(); progressBase = message; lastElapsedNotice = 0;
    setSyncProgress(step, 'running', message);
  };
  setSyncCenterActionsBusy(true);
  const startingCount = pendingSyncCountForCurrentSchool();
  showRunningStep(0, 'Step 1 of ' + (dataOnly ? '2' : '4') + ': checking school access…');
  const progressTimer = typeof setInterval === 'function' ? setInterval(() => {
    if (!progressActive || !current()) return;
    const elapsed = Math.floor((Date.now() - progressStartedAt) / 1000);
    if (elapsed < 20 || elapsed - lastElapsedNotice < 15) return;
    lastElapsedNotice = elapsed;
    setSyncProgress(progressStep, 'running', `${progressBase} ${elapsed}s on this step. ${elapsed >= 60 ? 'Taking longer than usual; check your connection. ' : 'Still working. '}Saved edits remain on this device until confirmed in the cloud.`);
  }, 5000) : null;
  if (status) status.textContent = 'Checking your account and uploading saved data edits…';
  try {
    // A normal connected session needs only a membership check here. A full
    // cloud pull follows below for Sync Everything.
    await revalidateAndSyncAfterReconnect(true, {userInitiated:true,metadataOnly:true});
    if (!verified()) throw new Error('Account verification is incomplete. Saved edits remain on this device.');
    historyStage = 'Data upload';
    showRunningStep(1, 'Step 2 of ' + (dataOnly ? '2' : '4') + ': uploading ' + startingCount + ' saved item' + (startingCount === 1 ? '' : 's') + '…');
    // Reconnect may report a conflict and return. Explicitly await the retained
    // outbox; downloading images does not confirm that data edits were uploaded.
    const failures = [];
    syncCenterUploadRunning = true;
    renderPendingSyncData();
    try { await flushAllSchoolHubWrites(); } catch (error) { failures.push(error.message || String(error)); }
    syncCenterUploadRunning = false;
    if (!verified()) return;
    const remainingAfterUpload = pendingSyncCountForCurrentSchool();
    renderPendingSyncData();
    if (dataOnly) {
      const pending = pendingSyncCountForCurrentSchool() > 0 || hasPendingSchoolHubSync();
      historyOutcome = pending || failures.length ? 'Incomplete' : 'Complete';
      progressActive = false;
      setSyncProgress(2, pending || failures.length ? 'error' : 'done', pending || failures.length
        ? `${Math.max(0, startingCount - remainingAfterUpload)} confirmed in cloud; ${remainingAfterUpload} still pending. Review item statuses below.`
        : `${startingCount} saved item${startingCount === 1 ? '' : 's'} confirmed in cloud. Data sync complete.`);
      if (status) status.textContent = pending || failures.length
        ? 'Data sync incomplete. ' + (pending ? 'Saved data edits are still pending. See Pending school data above. ' : '') + failures.join(' · ')
        : 'Saved data synced. No pending data edits.';
      renderCloudSyncStatus();
      renderPendingSyncData();
      updateOfflineModeBanner();
      const lastData = document.getElementById('syncLastData');
      if (lastData) lastData.textContent = formatSyncTime(localStorage.getItem(LAST_SYNCED_KEY));
      return;
    }
    historyStage = 'School data refresh';
    showRunningStep(2, `Step 3 of 4: ${Math.max(0, startingCount - remainingAfterUpload)} uploaded; refreshing school data…`);
    if (status) status.textContent = 'Refreshing school data…';
    try { await pullCloudData(); } catch (error) { failures.push('Cloud refresh: ' + (error.message || String(error))); }
    if (!verified()) return;
    renderCloudSyncStatus();
    renderClasses(); renderStudents(); renderSubjects(); renderStaff(); renderQuickAccessList(); renderHome();
    let result = {downloaded:0,repaired:0,failed:0};
    historyStage = 'Image sync';
    showRunningStep(3, 'Step 4 of 4: checking photos and signatures…');
    if (status) status.textContent = 'Checking photos and signatures…';
    try { result = await syncImagesFromCloud({ force: false }); } catch (error) { failures.push('Images: ' + (error.message || String(error))); }
    if (!verified()) return;
    historyDownloaded = result.downloaded || 0;
    historyFailed = result.failed || 0;
    renderImageSyncDiagnostics(result);
    const pending = pendingSyncCountForCurrentSchool() > 0 || hasPendingSchoolHubSync();
    historyOutcome = pending || failures.length || result.failed ? 'Incomplete' : 'Complete';
    progressActive = false;
    const remaining = pendingSyncCountForCurrentSchool();
    setSyncProgress(4, pending || failures.length || result.failed ? 'error' : 'done', pending || failures.length || result.failed
      ? `${Math.max(0, startingCount - remaining)} data item${startingCount - remaining === 1 ? '' : 's'} confirmed; ${remaining} pending; ${result.failed} image${result.failed === 1 ? '' : 's'} failed. Review details below.`
      : `Sync complete. ${startingCount} saved data item${startingCount === 1 ? '' : 's'} confirmed; ${result.downloaded} image${result.downloaded === 1 ? '' : 's'} downloaded.`);
    if (status) status.textContent = pending || failures.length
      ? 'Sync incomplete. ' + (pending ? 'Saved data edits are still pending. See Pending school data above. ' : '') + failures.join(' · ') + ' Images: ' + result.downloaded + ' downloaded, ' + result.failed + ' failed.'
      : result.failed ? 'Data edits uploaded. Image sync incomplete: ' + result.failed + ' failed.'
      : 'Sync complete: no pending data edits. Images: ' + result.downloaded + ' downloaded, ' + (result.repaired || 0) + ' metadata repaired, 0 failed.';
    await updateSyncCenter(result);
  } catch (e) {
    progressActive = false;
    if (current()) setSyncProgress(0, 'error', 'Sync stopped: ' + (e && e.message ? e.message : String(e || 'Unknown error')));
    if (current() && status) status.textContent = 'Data sync incomplete: ' + (e && e.message ? e.message : String(e || 'Unknown error')) + ' Saved edits remain on this device.';
  } finally {
    progressActive = false;
    if (progressTimer !== null && typeof clearInterval === 'function') clearInterval(progressTimer);
    syncCenterUploadRunning = false;
    if (!current()) {
      if (status) status.textContent = '';
      syncProgressOwner = '';
      setSyncProgress(0, 'waiting', 'Ready to check saved changes.');
    }
    if (current()) {
      renderPendingSyncData();
      recordSyncHistory({mode:dataOnly ? 'Saved data' : 'Everything',outcome:historyOutcome,stage:historyStage,started:startingCount,pending:pendingSyncCountForCurrentSchool(),downloaded:historyDownloaded,failed:historyFailed,durationSec:(Date.now()-attemptStartedAt)/1000},uid,school);
    }
    setSyncCenterActionsBusy(false);
  }
}

async function checkHealth() {
  const ids = ['healthAuth','healthFirestore','healthStorage','healthIndexedDB','healthLocalStorage','healthServiceWorker','healthSchool','healthRole','healthImages','healthReport'];
  ids.forEach(id => setStatusRow(id, 'checking', 'Checking…'));
  const summary = document.getElementById('healthSummary');
  if (summary) summary.textContent = 'Running read-only diagnostics…';

  // Authentication
  try {
    const user = FIREBASE_ENABLED && firebase.auth ? firebase.auth().currentUser : null;
    setStatusRow('healthAuth', user ? 'ok' : 'warn', user ? `✓ Signed in: ${user.email || user.uid}` : '⚠ Not signed in');
  } catch (e) { setStatusRow('healthAuth', 'fail', '✗ Authentication unavailable'); }

  // LocalStorage
  const usage = await getLocalStorageUsageBytes();
  setStatusRow('healthLocalStorage', usage == null ? 'fail' : 'ok', usage == null ? '✗ Unavailable' : `✓ ${bytesToText(usage)} used by localStorage`);

  // IndexedDB
  try {
    const db = await openImageDB();
    const count = await getImageCacheCount();
    setStatusRow('healthIndexedDB', db ? 'ok' : 'warn', db ? `✓ Available, ${count == null ? '?' : count} image${count === 1 ? '' : 's'}` : '⚠ IndexedDB unavailable');
  } catch (e) { setStatusRow('healthIndexedDB', 'fail', '✗ IndexedDB check failed'); }

  // Service worker
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration('./') : null;
    const swError = localStorage.getItem(SCHOOLHUB_SW_ERROR_KEY) || '';
    const bgSync = !!(reg && reg.sync && typeof reg.sync.register === 'function');
    const shell = reg?.active ? await readSchoolHubShellStatus(reg) : null;
    const complete = shell && !shell.unavailable && shell.cached === shell.expected;
    const shellDetail = shell ? `${shell.cached}/${shell.expected} required files cached` : 'offline files not verified';
    if (swError) setStatusRow('healthServiceWorker', complete ? 'warn' : 'fail', '⚠ Update issue: ' + swError + (complete ? ' Current '+shellDetail+'.' : ''));
    else if (complete) setStatusRow('healthServiceWorker', 'ok', `✓ Active v${shell.version} · ${shellDetail} · Background Sync ${bgSync ? 'available' : 'fallback mode'}`);
    else if (reg?.active) setStatusRow('healthServiceWorker', shell && !shell.unavailable ? 'fail' : 'warn', `⚠ Active · ${shellDetail}`);
    else setStatusRow('healthServiceWorker', 'warn', reg ? '⚠ Registered but not active' : '⚠ Not registered');
  } catch (e) { setStatusRow('healthServiceWorker', 'fail', '✗ Service worker check failed'); }

  if (!FIREBASE_ENABLED || !currentSchoolId) {
    setStatusRow('healthFirestore', 'warn', '⚠ Cloud disabled or no school selected');
    setStatusRow('healthStorage', 'warn', '⚠ Cloud disabled or no school selected');
    setStatusRow('healthSchool', 'warn', '⚠ No active school session');
    setStatusRow('healthRole', currentRole ? 'ok' : 'warn', currentRole ? `✓ ${currentRole}` : '⚠ No active role');
    setStatusRow('healthImages', 'warn', '⚠ Cloud image check requires a school session');
  } else {
    try {
      const snap = await schoolRef().get();
      setStatusRow('healthFirestore', snap.exists ? 'ok' : 'warn', snap.exists ? '✓ Firestore read successful' : '⚠ School document not found');
      setStatusRow('healthSchool', snap.exists ? 'ok' : 'warn', snap.exists ? `✓ School ${currentSchoolId}` : '⚠ School profile unavailable');
    } catch (e) { setStatusRow('healthFirestore', 'fail', '✗ Firestore read failed: ' + (e.message || e)); setStatusRow('healthSchool', 'fail', '✗ School profile unavailable'); }
    try {
      const manifestSnap = await schoolRef().collection('imageAssets').limit(1).get();
      if (manifestSnap.empty) {
        setStatusRow('healthStorage', 'warn', '⚠ Storage reachable but no image manifest entries exist yet');
      } else {
        const asset = manifestSnap.docs[0].data() || {};
        if (!asset.storagePath) throw new Error('Image manifest contains no Storage path.');
        const meta = await storageRef(asset.storagePath).getMetadata();
        setStatusRow('healthStorage', meta ? 'ok' : 'warn', meta ? '✓ Storage file access successful' : '⚠ Storage file metadata unavailable');
      }
    } catch (e) { setStatusRow('healthStorage', 'fail', '✗ Storage file access failed: ' + (e.message || e)); }
    try {
      const inventory = await getCloudImageInventory();
      const localCount = await countCachedInventoryItems(inventory);
      const missing = Math.max(0, inventory.length - localCount);
      setStatusRow('healthImages', missing ? 'warn' : 'ok', missing ? `⚠ ${localCount}/${inventory.length} current cloud images cached locally` : `✓ ${inventory.length} current cloud images / ${localCount} local`);
    } catch (e) { setStatusRow('healthImages', 'fail', '✗ Image inventory failed'); }
  }

  setStatusRow('healthRole', currentRole && currentStatus === 'active' ? 'ok' : currentRole ? 'warn' : 'warn', currentRole ? `✓ ${currentRole} (${currentStatus || 'unknown'})` : '⚠ No active role');
  setStatusRow('healthReport', window.SchoolHubLibraries || window.jspdf?.jsPDF ? 'ok' : 'warn', window.SchoolHubLibraries || window.jspdf?.jsPDF ? '✓ PDF tools load when needed and are cached for offline use' : '⚠ PDF tools are unavailable');
  const screenTiming = document.getElementById('healthScreenTiming');
  if (screenTiming) screenTiming.textContent = screenRenderSummary();

  const quota = await getStorageQuotaInfo();
  if (quota && quota.usage != null && quota.quota) {
    const pct = (Number(quota.usage) / Number(quota.quota)) * 100;
    const quotaEl = document.getElementById('healthQuota');
    if (quotaEl) quotaEl.textContent = `Browser storage estimate: ${bytesToText(quota.usage)} / ${bytesToText(quota.quota)} (${pct.toFixed(1)}%)`;
  }
  if (summary) {
    const captured = readStartupFailureDiagnostic();
    summary.textContent = 'Diagnostics complete. Green items are healthy; yellow items need attention.' + (captured ? ' Last failed opening — ' + captured : ' No offline startup failure has been captured by this diagnostic.');
  }
}

function showSystemHealth() {
  const dialog = document.getElementById('systemHealthDialog');
  if (!dialog) return;
  dialog.classList.remove('hidden');
  document.getElementById('secureImageLinksWrap')?.classList.toggle('hidden', !isHeadTeacher());
  checkHealth();
}
function hideSystemHealth() {
  const dialog = document.getElementById('systemHealthDialog');
  if (dialog) dialog.classList.add('hidden');
}

document.getElementById('profileAboutBtn').addEventListener('click', () => {
  document.getElementById('profileDropdown').classList.add('hidden');
  showAboutDialog();
});
document.getElementById('profileAboutMenuBtn').addEventListener('click', () => {
  document.getElementById('profileDropdown').classList.add('hidden');
  showAboutDialog();
});
document.getElementById('profileInstallBtn').addEventListener('click', () => {
  document.getElementById('profileDropdown').classList.add('hidden');
  if (window.SchoolHubInstall) window.SchoolHubInstall.prompt();
  else alert('Install is not available yet. Please wait a moment, then try again.');
});
document.getElementById('aboutCloseBtn').addEventListener('click', hideAboutDialog);
document.getElementById('aboutDialog').addEventListener('click', e => {
  if (e.target.id === 'aboutDialog') hideAboutDialog();
});

document.getElementById('profileSyncCenterBtn').addEventListener('click', () => {
  document.getElementById('profileDropdown').classList.add('hidden');
  showSyncCenter();
});
document.getElementById('profileSystemHealthBtn').addEventListener('click', () => {
  document.getElementById('profileDropdown').classList.add('hidden');
  showSystemHealth();
});
const profileBillingBtn = document.getElementById('profileBillingBtn');
if (profileBillingBtn) {
  profileBillingBtn.classList.toggle('hidden', !isHeadTeacher());
  profileBillingBtn.addEventListener('click', () => {
    document.getElementById('profileDropdown').classList.add('hidden');
    if (!isHeadTeacher()) { showView('home'); return; }
    showView('billing');
  });
}
document.getElementById('syncCenterCloseBtn').addEventListener('click', hideSyncCenter);
document.getElementById('syncCenterDialog').addEventListener('click', e => { if (e.target.id === 'syncCenterDialog') hideSyncCenter(); });
document.getElementById('syncCenterRefreshBtn').addEventListener('click', updateSyncCenter);
document.getElementById('syncCenterSyncBtn').addEventListener('click', runSyncCenterSync);
document.getElementById('syncCenterDataBtn').addEventListener('click', () => runSyncCenterSync({dataOnly:true}));
const syncCenterRecoverBtn = document.getElementById('syncCenterRecoverBtn');
if (syncCenterRecoverBtn) {
  syncCenterRecoverBtn.addEventListener('click', async () => {
    const status = document.getElementById('syncCenterActionStatus');
    if (!isHeadTeacher()) {
      if (status) status.textContent = 'Only the Head Teacher can recover local images to the cloud.';
      return;
    }
    const generation = sessionGeneration, uid = currentUid, school = currentSchoolId, started = pendingSyncCountForCurrentSchool(), startedAt = Date.now();
    let outcome = 'Stopped', published = 0, failed = 0;
    setSyncCenterActionsBusy(true);
    if (status) status.textContent = 'Registering this browser’s local images in the cloud…';
    try {
      const result = await publishLocalImagesToCloud();
      published = result.published || 0; failed = result.failed || 0; outcome = failed ? 'Incomplete' : 'Complete';
      if (status) status.textContent = `Recovery complete: ${result.published} published, ${result.skipped} already registered, ${result.failed} failed.`;
      await updateSyncCenter(result);
    } catch (e) {
      if (status) status.textContent = 'Image recovery failed: ' + (e.message || e);
    } finally {
      if (isCurrentSession(generation, uid, school)) recordSyncHistory({mode:'Image recovery',outcome,stage:'Image recovery',started,pending:pendingSyncCountForCurrentSchool(),published,failed,durationSec:(Date.now()-startedAt)/1000},uid,school);
      setSyncCenterActionsBusy(false);
    }
  });
}

document.getElementById('systemHealthCloseBtn').addEventListener('click', hideSystemHealth);
document.getElementById('systemHealthDialog').addEventListener('click', e => { if (e.target.id === 'systemHealthDialog') hideSystemHealth(); });
document.getElementById('systemHealthRefreshBtn').addEventListener('click', checkHealth);
let imageLinksMaintenanceBusy=false;
document.getElementById('secureImageLinksBtn').addEventListener('click',async()=>{
 if(imageLinksMaintenanceBusy||!isHeadTeacher())return;
 const status=document.getElementById('secureImageLinksStatus'),button=document.getElementById('secureImageLinksBtn');
 if(navigator.onLine===false||offlineAuthenticatedMode){status.textContent='Reconnect and verify your school before securing old links.';return;}
 if(!confirm('Revoke previously issued school image links? Updated SchoolHub keeps images available through signed-in access. Old app versions may need to reopen online. Downloaded copies cannot be recalled.'))return;
 const generation=sessionGeneration,uid=currentUid,school=currentSchoolId;imageLinksMaintenanceBusy=true;button.disabled=true;
 let cursor='',total=0,scanned=0;
 try{do{if(!isCurrentSession(generation,uid,school)||!isHeadTeacher())throw Error('Your account or school changed.');status.textContent='Securing old image links…';const result=await safetyCall('revokeSchoolImageLinks',{expectedUid:uid,expectedSchoolId:school,cursor});if(!isCurrentSession(generation,uid,school))throw Error('Your account or school changed.');total+=result.revoked;scanned+=result.scanned;cursor=result.cursor||'';}while(cursor);
 status.textContent='Complete: '+scanned+' image files checked; '+total+' files had old links revoked.';
 }catch(error){status.textContent='Not complete. Some files may already be secured; retry to finish. '+(error.message||error);}finally{imageLinksMaintenanceBusy=false;button.disabled=false;}
});


document.getElementById('aboutCheckUpdateBtn').addEventListener('click', () => window.SchoolHubUpdates?.check());
const syncCenterImagesBtn = document.getElementById('syncCenterImagesBtn');
if (syncCenterImagesBtn) {
  syncCenterImagesBtn.addEventListener('click', async () => {
    const status = document.getElementById('syncCenterActionStatus');
    if (syncCenterImagesBtn.disabled) return;
    const generation = sessionGeneration, uid = currentUid, school = currentSchoolId, started = pendingSyncCountForCurrentSchool(), startedAt = Date.now();
    let outcome = 'Stopped', published = 0, downloaded = 0, failed = 0;
    setSyncCenterActionsBusy(true);
    if (status) status.textContent = 'Synchronizing images…';
    try {
      let recovery = { published: 0, skipped: 0, failed: 0 };
      if (isHeadTeacher()) recovery = await publishLocalImagesToCloud();
      published = recovery.published || 0; failed = recovery.failed || 0;
      const result = await syncImagesFromCloud({ force: false });
      downloaded = result.downloaded || 0; failed += result.failed || 0; outcome = failed ? 'Incomplete' : 'Complete';
      if (status) status.textContent = `${result.failed + (recovery.failed || 0) ? 'Image sync incomplete' : 'Sync complete (images only)'}: ${result.local}/${result.total} cloud images local, ${result.downloaded} downloaded, ${recovery.published || 0} local image${recovery.published === 1 ? '' : 's'} published, ${result.failed + (recovery.failed || 0)} failed`;
      await updateSyncCenter();
    } catch (err) {
      if (status) status.textContent = 'Image sync failed: ' + (err && err.message ? err.message : String(err));
    } finally {
      if (isCurrentSession(generation, uid, school)) recordSyncHistory({mode:'Images',outcome,stage:'Image sync',started,pending:pendingSyncCountForCurrentSchool(),published,downloaded,failed,durationSec:(Date.now()-startedAt)/1000},uid,school);
      setSyncCenterActionsBusy(false);
    }
  });
}

document.addEventListener('click', e => {
  const dropdown = document.getElementById('profileDropdown');
  const menu = document.querySelector('.profile-menu');
  if (!dropdown.classList.contains('hidden') && !menu.contains(e.target)) {
    dropdown.classList.add('hidden');
  }
});

document.getElementById('profileCloseBtn').addEventListener('click',()=>{
  document.getElementById('profileDropdown').classList.add('hidden');
  document.getElementById('profileBtn').focus();
});
const accountMenuButton=document.getElementById('profileBtn'),accountMenuDropdown=document.getElementById('profileDropdown');
new MutationObserver(()=>{const open=!accountMenuDropdown.classList.contains('hidden');accountMenuButton.setAttribute('aria-expanded',String(open));document.documentElement.classList.toggle('profile-menu-open',open);}).observe(accountMenuDropdown,{attributes:true,attributeFilter:['class']});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!accountMenuDropdown.classList.contains('hidden')){accountMenuDropdown.classList.add('hidden');accountMenuButton.focus();}});
/* ---------- Setup ---------- */
function updateGradingChoiceSummary() {
  const choice = document.getElementById('gradingWeightPreset')?.value;
  const summary = document.getElementById('gradingChoiceSummary');
  if (!summary) return;
  summary.textContent = choice === '30-70'
    ? 'Primary & JHS: WAEC-style grades and remarks, with Class 30% and Exam 70%. Nursery/KG keeps its A–E grades and remarks.'
    : 'Primary & JHS: GES grades and remarks, with Class 50% and Exam 50%. Nursery/KG keeps its A–E grades and remarks.';
}
document.getElementById('gradingWeightPreset')?.addEventListener('change', updateGradingChoiceSummary);
let logoPreviewRequest = 0;
function loadSettingsForm() {
  const s = DB.get(KEYS.settings, {});
  document.getElementById('schoolRegistrationNumber').value = s.registeredEmisNumber || '';
  document.getElementById('schoolName').value = s.schoolName || '';
  document.getElementById('schoolAddress').value = s.address || '';
  document.getElementById('schoolEmail').value = s.email || '';
  document.getElementById('schoolPhone').value = s.phone || '';
  document.getElementById('currentTerm').value = s.currentTerm || 'Term 1';
  document.getElementById('currentYear').value = s.currentYear || '';
  const activeTermKey = termYearKey(s.currentTerm || 'Term 1', s.currentYear || '');
  const savedTermDates = s.termDates && typeof s.termDates === 'object' ? s.termDates[activeTermKey] : null;
  document.getElementById('termStartDate').value = (savedTermDates && savedTermDates.start) || s.termStartDate || '';
  document.getElementById('termEndDate').value = (savedTermDates && savedTermDates.end) || s.termEndDate || '';
  document.getElementById('attendanceOutOf').value = calculateTimesOpen(s.currentTerm || 'Term 1', s.currentYear || '') || '';
  document.getElementById('nextTermBegins').value = s.nextTermBegins || '';
  document.getElementById('reportLayout').value = s.reportLayout || 'standard';
  document.getElementById('gradingWeightPreset').value = s.gradingWeightPreset === '30-70' ? '30-70' : '50-50';
  updateGradingChoiceSummary();
  if (document.getElementById('reportThemeSelect')) document.getElementById('reportThemeSelect').value = s.reportTheme || 'schoolhub';
  const wrap = document.getElementById('logoPreviewWrap');
  const img = document.getElementById('logoPreview');
  const status = document.getElementById('logoPreviewStatus');
  const request = ++logoPreviewRequest;
  const token = sessionGeneration, uid = currentUid, schoolId = currentSchoolId;
  const storagePath = s.logoStoragePath || '', sourceUrl = s.logoUrl || '';
  const showLogo = dataUrl => {
    if (request !== logoPreviewRequest || !isCurrentSession(token, uid, schoolId)) return;
    img.onload = () => {
      if (request !== logoPreviewRequest || !isCurrentSession(token, uid, schoolId)) return;
      img.classList.remove('hidden');
      status.classList.add('hidden');
    };
    img.onerror = () => {
      if (request !== logoPreviewRequest || !isCurrentSession(token, uid, schoolId)) return;
      img.classList.add('hidden');
      status.textContent = 'Saved logo could not be displayed.';
      status.classList.remove('hidden');
    };
    img.src = dataUrl;
  };
  img.onload = null;
  img.onerror = null;
  img.classList.add('hidden');
  img.removeAttribute('src');
  const hasLogo = isDataImage(s.logo) || !!storagePath || !!sourceUrl;
  wrap.classList.toggle('hidden', !hasLogo);
  if (!hasLogo) return;
  status.textContent = 'Loading saved logo…';
  status.classList.remove('hidden');
  if (isDataImage(s.logo)) { showLogo(s.logo); return; }
  hydrateImageCacheFromStorage('logo', 'school', storagePath, sourceUrl).then(dataUrl => {
    if (request !== logoPreviewRequest || !isCurrentSession(token, uid, schoolId)) return;
    const latest = DB.get(KEYS.settings, {});
    if ((latest.logoStoragePath || '') !== storagePath || (latest.logoUrl || '') !== sourceUrl) return;
    if (isDataImage(dataUrl)) showLogo(dataUrl);
    else status.textContent = 'Logo unavailable on this device. Try Sync Now when online.';
  }).catch(() => {
    if (request !== logoPreviewRequest || !isCurrentSession(token, uid, schoolId)) return;
    status.textContent = 'Logo unavailable on this device. Try Sync Now when online.';
  });
}

document.getElementById('recoverSetupBtn')?.addEventListener('click',async()=>{
  if(!requireHeadTeacher('recover school Setup'))return;
  const host=document.getElementById('setupRecoveryPreview'),school=currentSchoolId,token=sessionGeneration,user=currentUid;
  host.classList.remove('hidden');host.textContent='Checking saved Setup copies for this school…';
  const candidates=[];
  const add=(profile,label)=>{if(profile&&typeof profile.schoolName==='string'&&profile.schoolName.trim())candidates.push({profile,label});};
  const prefix=recoveryKey(school);
  for(let i=0;i<localStorage.length;i++){
    const key=localStorage.key(i);
    if(key!==prefix && !key.startsWith(prefix+'__'))continue;
    try{const snapshot=JSON.parse(localStorage.getItem(key));if(snapshot.schoolId===school)add(snapshot.data?.settings,'Device backup · '+(snapshot.createdAt||'date unavailable'));}catch(e){}
  }
  let cloudError='';
  if(FIREBASE_ENABLED&&school){try{const saved=await schoolRef().collection('profileRecovery').doc('previous').get({source:'server'});if(saved.exists&&saved.data().schoolId===school)add(saved.data().profile,'Previous cloud Setup');}catch(e){cloudError=' Cloud backup could not be checked: '+(e.message||e);}}
  if(!isCurrentSession(token,user,school))return;
  host.replaceChildren();
  if(!candidates.length){host.textContent='No named Setup copy was found for this school on this device.'+cloudError+' Try this on a device that previously had the correct Setup, or enter the correct school details. No data has been changed.';return;}
  candidates.forEach(({profile,label})=>{
    const card=document.createElement('div'),description=document.createElement('p'),button=document.createElement('button');
    description.textContent=label+' — '+profile.schoolName+' · '+(profile.currentTerm||'Term not saved')+' · '+(profile.currentYear||'Year not saved');
    button.type='button';button.className='btn-secondary';button.textContent='Load this Setup for review';
    button.onclick=()=>{
      if(!isCurrentSession(token,user,school))return;
      const fields={schoolName:'schoolName',registeredEmisNumber:'schoolRegistrationNumber',address:'schoolAddress',phone:'schoolPhone',email:'schoolEmail',currentYear:'currentYear',currentTerm:'currentTerm',nextTermBegins:'nextTermBegins',reportLayout:'reportLayout',gradingWeightPreset:'gradingWeightPreset',reportTheme:'reportThemeSelect',headTeacherId:'headTeacherSelect'};
      Object.entries(fields).forEach(([key,id])=>{const input=document.getElementById(id);if(input&&profile[key]!==undefined)input.value=profile[key];});
      updateGradingChoiceSummary();
      const dates=profile.termDates?.[termYearKey(profile.currentTerm,profile.currentYear)]||{};
      document.getElementById('termStartDate').value=dates.start||profile.termStartDate||'';
      document.getElementById('termEndDate').value=dates.end||profile.termEndDate||'';
      host.textContent='Saved copy loaded into the form only. Review the details above, then choose Save Settings. No cloud data has been changed.';
      document.getElementById('schoolName').focus();
    };
    card.append(description,button);host.append(card);
  });
});

document.getElementById('schoolLogo').addEventListener('change', async e => {
  if (!requireHeadTeacher('upload the school logo')) return;
  const file = e.target.files[0];
  if (!file) return;
  const assetPath = schoolAssetPath(file, 'logos', 'school-logo');
  try {
    // v36: logo is cached locally before cloud backup.
    const dataUrl = await fileToDataUrl(file);
    if (!isDataImage(dataUrl)) throw new Error('The selected logo file is not a readable image.');
    await cacheLocalImageWithMeta(imageCacheKey('logo', 'school'), dataUrl, {
      storagePath: assetPath,
      sourceUrl: '',
      updatedAt: new Date().toISOString()
    });
    const s = DB.get(KEYS.settings, {});
    s.logo = dataUrl;
    s.logoUrl = '';
    s.logoStoragePath = assetPath;
    DB.set(KEYS.settings, s);
    loadSettingsForm();
    auditAction('update', 'settings-logo', 'school', 'Updated school logo');

    try {
      const url = await uploadSchoolAsset(file, 'logos', 'school-logo');
      const latest = DB.get(KEYS.settings, {});
      latest.logo = dataUrl;
      latest.logoUrl = url || '';
      latest.logoStoragePath = assetPath;
      DB.set(KEYS.settings, latest);
      if (FIREBASE_ENABLED && currentSchoolId) {
        await saveCloudImageReference('logo','school',assetPath);
        await upsertImageManifest('logo', 'school', { storagePath: assetPath, sourceUrl: url || '', storageUpdatedAt: new Date().toISOString() });
      }
      loadSettingsForm();
    } catch (cloudError) {
      console.warn('School logo cloud backup pending:', cloudError);
      alert(`School logo saved on this browser. Firebase backup is pending.\n\n${cloudError.message || cloudError}`);
    }
  } catch (err) {
    alert('Could not save the school logo locally: ' + (err.message || err));
  } finally {
    e.target.value = '';
  }
});

document.getElementById('removeLogo').addEventListener('click', () => {
  if (!requireHeadTeacher('change school settings')) return;
  const s = DB.get(KEYS.settings, {});
  const oldUrl = s.logoUrl || s.logo || '';
  s.logo = '';
  s.logoUrl = '';
  s.logoStoragePath = '';
  removeCachedLocalImage(imageCacheKey('logo', 'school'));
  DB.set(KEYS.settings, s);
  loadSettingsForm();
  const cloud = (FIREBASE_ENABLED && currentSchoolId)
    ? saveCloudImageReference('logo','school','').then(()=>removeImageManifest('logo','school'))
    : Promise.resolve();
  cloud.then(() => removeStorageFile(oldUrl)).then(() => loadSettingsForm()).catch(error=>{
    console.warn('School logo removal is pending cloud confirmation:',error);
    loadSettingsForm();
  });
});

document.getElementById('saveSettings').addEventListener('click', () => {
  if (!requireHeadTeacher('change school settings')) return;
  const s = DB.get(KEYS.settings, {});
  s.registeredEmisNumber = document.getElementById('schoolRegistrationNumber').value.trim();
  s.schoolName = document.getElementById('schoolName').value.trim();
  if(!s.schoolName){alert('Enter the school name before saving Setup. No settings were changed.');return;}
  s.address = document.getElementById('schoolAddress').value.trim();
  s.email = document.getElementById('schoolEmail').value.trim();
  s.phone = document.getElementById('schoolPhone').value.trim();
  s.currentTerm = document.getElementById('currentTerm').value;
  s.currentYear = document.getElementById('currentYear').value.trim();
  s.termDates = (s.termDates && typeof s.termDates === 'object') ? s.termDates : {};
  const termDateKey = termYearKey(s.currentTerm, s.currentYear);
  const termStart = document.getElementById('termStartDate').value;
  const termEnd = document.getElementById('termEndDate').value;
  if (termDateKey && termStart && termEnd) s.termDates[termDateKey] = { start: termStart, end: termEnd };
  else if (termDateKey && (!termStart || !termEnd)) delete s.termDates[termDateKey];
  s.attendanceOutOf = String(calculateTimesOpen(s.currentTerm, s.currentYear) || '');
  s.nextTermBegins = document.getElementById('nextTermBegins').value;
  s.reportLayout = document.getElementById('reportLayout').value;
  const selectedWeights = document.getElementById('gradingWeightPreset').value;
  const weightPeriod = termYearKey(s.currentTerm, s.currentYear);
  s.gradingWeightsByTerm = s.gradingWeightsByTerm && typeof s.gradingWeightsByTerm === 'object' && !Array.isArray(s.gradingWeightsByTerm) ? s.gradingWeightsByTerm : {};
  const previousWeights = s.gradingWeightsByTerm[weightPeriod] || (weightPeriod === termYearKey(DB.get(KEYS.settings, {}).currentTerm, DB.get(KEYS.settings, {}).currentYear) ? s.gradingWeightPreset : '') || '50-50';
  if (weightPeriod && previousWeights !== selectedWeights) {
    const hasGrades = Object.keys(DB.get(KEYS.grades, {})).some(key => key.endsWith(`__${weightPeriod}`));
    const schemeName = selectedWeights === '30-70' ? 'WAEC Grading (30/70)' : 'SBA Grading (50/50)';
    if (hasGrades && !confirm(`Changing this term to ${schemeName} will recalculate saved totals, grades, rankings and reports. The raw marks will stay the same. Continue?`)) return;
  }
  s.gradingWeightPreset = selectedWeights;
  if (weightPeriod) s.gradingWeightsByTerm[weightPeriod] = selectedWeights;
  s.reportTheme = document.getElementById('reportThemeSelect') ? document.getElementById('reportThemeSelect').value : (s.reportTheme || 'schoolhub');
  if (isActiveGuest()) s.reportTheme = 'bw';
  s.headTeacherId = document.getElementById('headTeacherSelect').value;
  if(DB.set(KEYS.settings, s)===false)return;
  if(typeof window!=='undefined')window.SchoolHubAutomaticSync?.saved('setup');
  auditAction('update', 'settings', 'school', 'Updated school and report settings');
  alert('Settings saved. School name on report: ' + (s.schoolName || '(not set)'));
});


/* ---------- v40 Academic Year Rollover ---------- */
let yearRolloverDraft = null;

function nextAcademicYearLabel(year) {
  const match = String(year || '').trim().match(/^(\d{4})\s*\/\s*(\d{4})$/);
  if (!match) return '';
  const first = Number(match[1]), second = Number(match[2]);
  if (second !== first + 1) return '';
  return `${first + 1}/${second + 1}`;
}

function rolloverSafeId(year) {
  return String(year || '').trim().replace(/[^0-9A-Za-z]+/g, '_').replace(/^_+|_+$/g, '');
}

function rolloverStudents() {
  return DB.get(KEYS.students, []).filter(student => student && student.id && student.isActive !== false);
}

function rolloverClassSnapshot(classes = DB.get(KEYS.classes, [])) {
  const entries = (Array.isArray(classes) ? classes : [])
    .filter(c => c && c.id !== undefined && c.id !== null && String(c.id))
    .map(c => [String(c.id), String(c.name || '')])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return Object.fromEntries(entries);
}

function rolloverRosterSnapshot(students = rolloverStudents()) {
  return Object.fromEntries(students
    .map(student => [String(student.id), String(student.classId || '')])
    .sort((a, b) => a[0].localeCompare(b[0])));
}

function rolloverClassOptions(selectedId, includeBlank, classes = DB.get(KEYS.classes, [])) {
  let html = includeBlank ? '<option value="">Choose a next-year class</option>' : '';
  html += classes.map(c => `<option value="${escapeHtml(c.id)}" ${String(c.id) === String(selectedId || '') ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('');
  return html;
}

function rolloverDefaultDestination(classId, classes = DB.get(KEYS.classes, [])) {
  const index = classes.findIndex(c => String(c.id) === String(classId));
  return index >= 0 && index < classes.length - 1 ? classes[index + 1].id : '';
}

function buildYearRolloverDraft() {
  const settings = DB.get(KEYS.settings, {});
  const fromYear = String(settings.currentYear || '').trim();
  const toYear = nextAcademicYearLabel(fromYear);
  const classes = DB.get(KEYS.classes, []);
  const students = rolloverStudents();
  const decisions = Object.fromEntries(students.map(student => [String(student.id), { decision:'', destinationClassId:'' }]));
  const classDestinations = Object.fromEntries(classes
    .filter(c => c && c.id !== undefined && c.id !== null)
    .map(c => [String(c.id), rolloverDefaultDestination(c.id, classes)]));
  const expectedRoster = Object.fromEntries(students.map(student => [String(student.id), String(student.classId || '')]).sort((a,b) => a[0].localeCompare(b[0])));
  const expectedClasses = Object.fromEntries(classes.filter(c => c && c.id !== undefined && c.id !== null)
    .map(c => [String(c.id), String(c.name || '')]).sort((a,b) => a[0].localeCompare(b[0])));
  return {
    fromYear,
    fromTerm:settings.currentTerm,
    toYear,
    classes,
    classDestinations,
    appliedClassMappings:{},
    decisions,
    expectedRoster,
    expectedClasses,
    createdAt: new Date().toISOString()
  };
}

function rolloverDecisionLabel(value) {
  return ({ promote:'Promote', repeat:'Repeat', graduate:'Graduate / Complete', leave:'Transfer / Leave' })[value] || value;
}

function rolloverCounts(draft) {
  const counts = { promote:0, repeat:0, graduate:0, leave:0, strike:0, unresolved:0 };
  const students = rolloverStudents();
  const classIds = new Set(DB.get(KEYS.classes, []).map(c => String(c.id)));
  students.forEach(student => {
    const d = draft.decisions[student.id] || {};
    if (!['promote','repeat','graduate','leave'].includes(d.decision)) { counts.unresolved++; return; }
    if (d.decision === 'promote' && !classIds.has(String(d.destinationClassId || ''))) { counts.unresolved++; return; }
    if (d.decision === 'repeat' && !classIds.has(String(student.classId || ''))) { counts.unresolved++; return; }
    counts[d.decision]++;
  });
  return counts;
}

function selectSchoolSetupTab(selectedTab) {
  const tabs = document.querySelectorAll('#schoolSetupTabs [role="tab"]');
  for (const tab of tabs) {
    const selected = tab === selectedTab;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !selected;
  }
}

document.getElementById('schoolSetupTabs')?.addEventListener('click', event => {
  const tab = event.target.closest('[role="tab"]');
  if (tab && !tab.hidden) selectSchoolSetupTab(tab);
});

document.getElementById('schoolSetupTabs')?.addEventListener('keydown', event => {
  const tabs = Array.from(event.currentTarget.querySelectorAll('[role="tab"]:not([hidden])'));
  const index = tabs.indexOf(event.target);
  if (index < 0) return;
  let next;
  switch (event.key) {
    case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
    case 'ArrowRight': next = (index + 1) % tabs.length; break;
    case 'Home': next = 0; break;
    case 'End': next = tabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  selectSchoolSetupTab(tabs[next]);
  tabs[next].focus();
});

document.getElementById('saveTermSettings')?.addEventListener('click', () => {
  document.getElementById('saveSettings').click();
});
document.getElementById('viewTermHistoryBtn')?.addEventListener('click', () => showView('history'));

function renderYearRollover() {
  const section = document.getElementById('yearRolloverSection');
  const host = document.getElementById('yearRolloverWorkspace');
  const openBtn = document.getElementById('openYearRolloverBtn');
  if (!section || !host || !openBtn) return;

  const allowed = isHeadTeacher() || isActiveGuest();
  const yearTab = document.getElementById('setupYearTab');
  yearTab.hidden = !allowed;
  if (!allowed) {
    if (!section.hidden) selectSchoolSetupTab(document.getElementById('setupSchoolTab'));
    return;
  }

  if (!yearRolloverDraft) {
    host.classList.add('hidden');
    openBtn.textContent = 'Start Year Rollover';
    return;
  }

  const draft = yearRolloverDraft;
  const students = rolloverStudents();
  const classes = Array.isArray(draft.classes) ? draft.classes : [];
  const byClass = classes.map(c => ({
    classInfo: c,
    students: students.filter(s => String(s.classId) === String(c.id))
  }));
  const knownClassIds = new Set(classes.map(c => String(c.id)));
  const unplacedStudents = students.filter(s => !knownClassIds.has(String(s.classId || '')));
  if (unplacedStudents.length) byClass.push({
    classInfo:{id:'__missing_class__',name:'Unassigned / missing class'},
    students:unplacedStudents,
    missingClass:true
  });
  const counts = rolloverCounts(draft);

  host.classList.remove('hidden');
  openBtn.textContent = 'Restart Rollover';

  let html = `
    <div class="year-rollover-guide" aria-label="Year rollover steps">
      <div><strong>1. Check classes</strong><span>SchoolHub uses one shared class list across years. Rollover maps students between existing classes; do not rename or delete classes to move learners. Their IDs keep past records linked.</span></div>
      <div><strong>2. Review the class map</strong><span>Choose a next class for each current class and apply it, or make individual student decisions below. Nothing is decided until you apply a class map or choose a student decision.</span></div>
      <div><strong>3. Check and apply</strong><span>Download the year-end backup, review every student and confirm the new year starts at Term 1.</span></div>
    </div>
    <div class="year-rollover-period">
      <label>Current Academic Year
        <input type="text" value="${escapeHtml(draft.fromYear)}" readonly>
      </label>
      <label>New Academic Year
        <input type="text" id="rolloverNewYear" value="${escapeHtml(draft.toYear)}" readonly aria-describedby="rolloverNewYearHint">
        <small id="rolloverNewYearHint" class="hint">The next consecutive year is filled in automatically. The rollover begins at Term 1.</small>
      </label>
    </div>
    <div class="rollover-safety-note">
      <strong>What changes:</strong> each student's current class or enrolment status and the school's current academic year and term.<br>
      <strong>What stays in place:</strong> class records and IDs, subjects, staff assignments, past attendance, grades, remarks, weekly supervision checks and lesson observations. A year-end snapshot of the supported academic records is saved before the change. Supervision and observation records are left untouched.
    </div>`;

  byClass.forEach(group => {
    const classId = String(group.classInfo.id);
    const destination = draft.classDestinations?.[classId] || '';
    const applied = Boolean(draft.appliedClassMappings?.[classId]);
    const destinationClass = classes.find(c => String(c.id) === String(destination));
    const mapStatus = applied
      ? `Applied to ${group.students.length} student${group.students.length === 1 ? '' : 's'}. Review student exceptions below.`
      : destination
        ? `Suggested from the Setup class order: ${destination === classId ? 'same class (repeat)' : (destinationClass?.name || 'selected class')}. Not applied yet.`
        : 'No next class suggested. Choose a class or decide each student individually.';
    html += `<section class="rollover-class-card" data-rollover-class-card="${escapeHtml(classId)}">
      <div class="rollover-class-head">
        <div><h4>${escapeHtml(group.classInfo.name)}</h4><span>${group.students.length} active student${group.students.length === 1 ? '' : 's'}</span></div>
      </div>`;
    if (group.missingClass) {
      html += '<p class="rollover-missing-class form-validation">These students are assigned to a class that is not in Setup. Choose a valid destination for each student; repeating here is unavailable until the missing class is restored.</p>';
    } else {
      html += `<div class="rollover-class-map">
        <label>Next-year class for ${escapeHtml(group.classInfo.name)}
          <select class="rollover-class-destination" data-class="${escapeHtml(classId)}">${rolloverClassOptions(destination, true, classes)}</select>
        </label>
        <button type="button" class="btn-secondary rollover-apply-class-map" data-class="${escapeHtml(classId)}" ${!destination || !group.students.length ? 'disabled' : ''}>${destination === classId ? 'Apply as repeat' : 'Apply to all students'}</button>
      </div>
      <p class="rollover-class-map-status hint" data-class="${escapeHtml(classId)}">${escapeHtml(mapStatus)}</p>`;
    }
    if (group.students.length) {
      html += `<div class="table-scroll"><table class="grades-table rollover-table">
        <thead><tr><th>Student</th><th>Decision</th><th>Destination</th></tr></thead><tbody>`;
      group.students.forEach(student => {
        const d = draft.decisions[student.id] || {};
        html += `<tr data-student="${escapeHtml(student.id)}">
          <td><strong>${escapeHtml(student.name || 'Unnamed student')}</strong><div class="meta">${escapeHtml(student.admissionId || '')}</div></td>
          <td><select class="rollover-decision" data-student="${escapeHtml(student.id)}">
            <option value="" ${!d.decision ? 'selected' : ''}>Choose a decision</option>
            <option value="promote" ${d.decision === 'promote' ? 'selected' : ''}>Promote</option>
            ${group.missingClass ? '' : `<option value="repeat" ${d.decision === 'repeat' ? 'selected' : ''}>Repeat</option>`}
            <option value="graduate" ${d.decision === 'graduate' ? 'selected' : ''}>Graduate / Complete</option>
            <option value="leave" ${d.decision === 'leave' ? 'selected' : ''}>Transfer / Leave</option>
          </select></td>
          <td><select class="rollover-destination" data-student="${escapeHtml(student.id)}" ${d.decision === 'promote' ? '' : 'disabled'}>
            ${rolloverClassOptions(d.destinationClassId || '', true, classes)}
          </select></td>
        </tr>`;
      });
      html += '</tbody></table></div>';
    } else {
      html += '<p class="rollover-empty-class hint">No active students are currently assigned to this class. The class itself will remain in Setup.</p>';
    }
    html += '</section>';
  });

  html += `<div class="rollover-review-card">
    <div><span>Promoted</span><strong>${counts.promote}</strong></div>
    <div><span>Repeated</span><strong>${counts.repeat}</strong></div>
    <div><span>Completed</span><strong>${counts.graduate}</strong></div>
    <div><span>Leaving</span><strong>${counts.leave}</strong></div>
    <div class="${counts.unresolved ? 'rollover-unresolved' : ''}"><span>Unresolved</span><strong>${counts.unresolved}</strong></div>
  </div>
  <div class="rollover-actions">
    <button type="button" id="downloadRolloverBackupBtn" class="btn-secondary">Download Year-End Backup</button>
    <button type="button" id="reviewYearRolloverBtn" class="btn-secondary">Review Rollover</button>
    <button type="button" id="cancelYearRolloverBtn" class="btn-text" data-dismiss-ui>Cancel</button>
  </div>
  <div id="yearRolloverReview"></div>`;

  host.innerHTML = html;

  host.querySelectorAll('.rollover-decision').forEach(select => {
    select.addEventListener('change', () => {
      const studentId = select.dataset.student;
      const student = students.find(s => String(s.id) === String(studentId));
      if (!student) return;
      const decision = select.value;
      const current = draft.decisions[studentId] || {};
      current.decision = decision;
      if (decision === 'repeat') current.destinationClassId = student.classId;
      else if (decision === 'promote' && !current.destinationClassId) current.destinationClassId = draft.appliedClassMappings?.[String(student.classId)]
        ? draft.classDestinations[String(student.classId)]
        : rolloverDefaultDestination(student.classId, classes);
      else if (decision === 'graduate' || decision === 'leave') current.destinationClassId = '';
      else if (!decision) current.destinationClassId = '';
      draft.decisions[studentId] = current;
      renderYearRollover();
    });
  });

  host.querySelectorAll('.rollover-destination').forEach(select => {
    select.addEventListener('change', () => {
      const studentId = select.dataset.student;
      draft.decisions[studentId] = Object.assign({}, draft.decisions[studentId] || {}, { destinationClassId: select.value });
      renderYearRollover();
    });
  });

  host.querySelectorAll('.rollover-class-destination').forEach(select => {
    select.addEventListener('change', () => {
      const classId = select.dataset.class;
      draft.classDestinations[classId] = select.value;
      draft.appliedClassMappings[classId] = false;
      const card = select.closest('[data-rollover-class-card]');
      const button = card?.querySelector('.rollover-apply-class-map');
      const status = card?.querySelector('.rollover-class-map-status');
      const target = classes.find(c => String(c.id) === select.value);
      if (button) {
        button.disabled = !select.value || !groupCountForClass(classId, students);
        button.textContent = select.value === classId ? 'Apply as repeat' : 'Apply to all students';
      }
      if (status) status.textContent = select.value
        ? `Selected ${target?.name || 'class'}; not applied yet.`
        : 'No next class selected. Choose a class or decide each student individually.';
    });
  });

  host.querySelectorAll('.rollover-apply-class-map').forEach(button => {
    button.addEventListener('click', () => {
      const classId = String(button.dataset.class || '');
      const destination = String(draft.classDestinations?.[classId] || '');
      if (!destination) return;
      const hasExistingChoices = students.some(student => String(student.classId) === classId && draft.decisions[student.id]?.decision);
      if (hasExistingChoices && !confirm('Applying this class map will replace the current decisions for every student in this class, including individual changes. Continue?')) return;
      students.filter(s => String(s.classId) === classId).forEach(student => {
        draft.decisions[student.id] = destination === classId
          ? { decision:'repeat', destinationClassId:classId }
          : { decision:'promote', destinationClassId:destination };
      });
      draft.appliedClassMappings[classId] = true;
      renderYearRollover();
    });
  });

  document.getElementById('downloadRolloverBackupBtn').addEventListener('click', downloadYearRolloverBackup);
  document.getElementById('reviewYearRolloverBtn').addEventListener('click', showYearRolloverReview);
  document.getElementById('cancelYearRolloverBtn').addEventListener('click', () => {
    const decided = Object.values(draft.decisions || {}).some(d => d && d.decision);
    if (decided && !confirm('Discard the decisions in this year rollover review? No school records have been changed.')) return;
    yearRolloverDraft = null;
    renderYearRollover();
  });
}

function groupCountForClass(classId, students = rolloverStudents()) {
  return students.filter(student => String(student.classId) === String(classId)).length;
}

function buildYearEndSnapshot(draft) {
  return {
    app: 'AlatiphA SchoolHub',
    type: 'academic-year-rollover',
    version: typeof APP_VERSION !== 'undefined' ? APP_VERSION : '',
    schoolId: currentSchoolId || '',
    createdAt: new Date().toISOString(),
    fromYear: draft.fromYear,
    toYear: draft.toYear,
    decisions: JSON.parse(JSON.stringify(draft.decisions || {})),
    classMappingSuggestions: JSON.parse(JSON.stringify(draft.classDestinations || {})),
    appliedClassMappings: JSON.parse(JSON.stringify(draft.appliedClassMappings || {})),
    data: {
      settings: DB.get(KEYS.settings, {}),
      classes: DB.get(KEYS.classes, []),
      subjects: DB.get(KEYS.subjects, []),
      students: DB.get(KEYS.students, []),
      grades: DB.get(KEYS.grades, {}),
      attendance: DB.get(KEYS.attendance, {}),
      teacherAttendance: DB.get(KEYS.teacherAttendance, {}),
      schoolCalendar: DB.get(KEYS.schoolCalendar, {}),
      remarks: DB.get(KEYS.remarks, {}),
      staff: DB.get(KEYS.staff, [])
    }
  };
}

function downloadYearRolloverBackup() {
  if (!yearRolloverDraft) return;
  const snapshot = buildYearEndSnapshot(yearRolloverDraft);
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type:'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `SchoolHub_Year_End_Backup_${rolloverSafeId(snapshot.fromYear) || 'year'}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function showYearRolloverReview() {
  if (!yearRolloverDraft) return;
  const draft = yearRolloverDraft;
  draft.toYear = nextAcademicYearLabel(draft.fromYear);
  const review = document.getElementById('yearRolloverReview');
  const counts = rolloverCounts(draft);
  const validYear = draft.toYear === nextAcademicYearLabel(draft.fromYear);
  const unresolved = counts.unresolved + (validYear ? 0 : 1);
  const classes = Array.isArray(draft.classes) ? draft.classes : [];
  const classPlan = classes.map(classInfo => {
    const classId = String(classInfo.id);
    const destinationId = draft.classDestinations?.[classId] || '';
    const destination = classes.find(item => String(item.id) === String(destinationId));
    const used = Boolean(draft.appliedClassMappings?.[classId]);
    const target = destination?.name || (groupCountForClass(classId) ? 'Individual student decisions' : 'No active students');
    return `<li><strong>${escapeHtml(classInfo.name)}</strong> → ${escapeHtml(target)}${used ? ' <span>Applied</span>' : destination ? ' <span>Suggested only</span>' : ''}</li>`;
  }).join('') + (rolloverStudents().some(student => !classes.some(classInfo => String(classInfo.id) === String(student.classId || '')))
    ? '<li><strong>Unassigned / missing class</strong> → individual student decisions required</li>' : '');

  review.innerHTML = `<div class="rollover-confirm-card">
    <h4>Review Rollover</h4>
    <p><strong>${escapeHtml(draft.fromYear || 'Current year')} → ${escapeHtml(draft.toYear || 'New year not set')}</strong></p>
    <p>${counts.promote} promoted · ${counts.repeat} repeated · ${counts.graduate} completed · ${counts.leave} leaving</p>
    <p><strong>New term:</strong> Term 1</p>
    <p><strong>Class plan</strong></p><ul class="rollover-review-map">${classPlan}</ul>
    ${unresolved ? `<p class="form-validation">${counts.unresolved} student decision(s) remain. Resolve each one before applying.</p>` : '<p class="hint">A year-end snapshot will be archived before the student roster and school year are updated. Past attendance, grades, supervision checks and lesson observations remain unchanged.</p>'}
    <button type="button" id="applyYearRolloverBtn" class="btn-primary" ${unresolved ? 'disabled' : ''}>Apply Rollover</button>
  </div>`;

  const apply = document.getElementById('applyYearRolloverBtn');
  if (apply) apply.addEventListener('click', applyYearRollover);
  review.scrollIntoView({ behavior:'smooth', block:'nearest' });
}

function storeLocalRolloverSnapshot(snapshot, rolloverId) {
  const key = ns(`arc_year_rollover_snapshot_${rolloverId}`);
  localStorage.setItem(key, JSON.stringify(snapshot));
  const indexKey = ns('arc_year_rollover_index');
  let index = [];
  try { index = JSON.parse(localStorage.getItem(indexKey) || '[]'); } catch (e) {}
  if (!Array.isArray(index)) index = [];
  if (!index.some(item => item && item.id === rolloverId)) {
    index.push({ id:rolloverId, fromYear:snapshot.fromYear, toYear:snapshot.toYear, createdAt:snapshot.createdAt });
    localStorage.setItem(indexKey, JSON.stringify(index));
  }
}

function cloudRolloverSnapshot(snapshot, rolloverId, counts) {
  if (!FIREBASE_ENABLED || !currentSchoolId) return Promise.resolve();
  const metaRef = schoolRef().collection('yearRollovers').doc(rolloverId);
  const json = JSON.stringify(snapshot);
  const chunkSize = 450000;
  const chunks = [];
  for (let i = 0; i < json.length; i += chunkSize) chunks.push(json.slice(i, i + chunkSize));

  return metaRef.get().then(existing => {
    if (existing.exists) throw new Error(`A rollover for ${snapshot.fromYear} has already been recorded.`);
    const operations = [
      batch => batch.set(metaRef, {
        fromYear: snapshot.fromYear,
        toYear: snapshot.toYear,
        createdBy: currentUid || '',
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        chunkCount: chunks.length,
        counts,
        immutable: true
      })
    ];
    chunks.forEach((chunk, index) => {
      operations.push(batch => batch.set(metaRef.collection('snapshot').doc(String(index).padStart(4,'0')), {
        index,
        total: chunks.length,
        encoding:'json',
        chunk
      }));
    });
    return commitChunks(operations);
  });
}

function rolloverUpdatedStudents(draft) {
  const now = new Date().toISOString();
  return DB.get(KEYS.students, []).map(student => {
    const decision = draft.decisions[student.id];
    if (!decision || student.isActive === false) return student;
    const fromClassId = student.classId;
    const next = Object.assign({}, student);
    next.classHistory = Object.assign({}, student.classHistory || {}, { [draft.fromYear]: fromClassId });
    next.rolloverHistory = Array.isArray(student.rolloverHistory) ? student.rolloverHistory.slice() : [];
    next.rolloverHistory.push({
      fromYear:draft.fromYear,
      toYear:draft.toYear,
      decision:decision.decision,
      fromClassId,
      toClassId:decision.decision==='promote'?decision.destinationClassId:decision.decision==='repeat'?fromClassId:'',
      at:now
    });
    if (decision.decision === 'promote') {
      next.classId = decision.destinationClassId;
      next.isActive = true;
      next.enrollmentStatus = 'active';
    } else if (decision.decision === 'repeat') {
      next.classId = fromClassId;
      next.isActive = true;
      next.enrollmentStatus = 'active';
    } else if (decision.decision === 'graduate') {
      next.isActive = false;
      next.enrollmentStatus = 'graduated';
      next.completedYear = draft.fromYear;
    } else if (decision.decision === 'leave') {
      next.isActive = false;
      next.enrollmentStatus = 'left';
      next.leftYear = draft.fromYear;
    }
    return next;
  });
}

async function applyYearRollover() {
  if (!yearRolloverDraft || !requireHeadTeacher('apply an academic year rollover')) return;
  const draft = yearRolloverDraft;
  draft.toYear = nextAcademicYearLabel(draft.fromYear);
  const counts = rolloverCounts(draft);
  if (counts.unresolved) { alert('Resolve every student decision and destination first.'); return; }
  if (!/^\d{4}\/\d{4}$/.test(draft.fromYear)||draft.toYear !== nextAcademicYearLabel(draft.fromYear)) {
    alert('Enter the next consecutive Academic Year in YYYY/YYYY format, for example 2027/2028.'); return;
  }
  const settings = DB.get(KEYS.settings, {});
  if (String(settings.currentYear || '').trim() !== draft.fromYear) {
    alert('The current Academic Year changed after this rollover was prepared. Restart the rollover.'); return;
  }
  if ((draft.fromTerm !== undefined && String(settings.currentTerm || '') !== String(draft.fromTerm || '')) ||
      (draft.expectedRoster && JSON.stringify(rolloverRosterSnapshot()) !== JSON.stringify(draft.expectedRoster)) ||
      (draft.expectedClasses && JSON.stringify(rolloverClassSnapshot()) !== JSON.stringify(draft.expectedClasses))) {
    alert('The current term, class list or student class placements changed after review. Restart the rollover and review the latest school data.'); return;
  }
  if (settings.currentTerm && settings.currentTerm !== 'Term 3') {
    const continueEarly = confirm(`Current term is ${settings.currentTerm}, not Term 3. Continue with end-of-year rollover anyway?`);
    if (!continueEarly) return;
  }
  if (!confirm(`Apply rollover from ${draft.fromYear} to ${draft.toYear}?\n\nThis will update the current class/enrolment status of ${rolloverStudents().length} students and start Term 1. A year-end snapshot is created first. Past attendance, grades, supervision checks and lesson observations remain unchanged.`)) return;

  const applyBtn = document.getElementById('applyYearRolloverBtn');
  if (applyBtn) { applyBtn.disabled = true; applyBtn.textContent = 'Applying…'; }

  try {
    if (FIREBASE_ENABLED && currentSchoolId && (cloudHydrationInProgress || !sessionDataReady)) {
      throw new Error('School data is still synchronizing. Wait for sync to finish and try again.');
    }

    const rolloverId = `year_${rolloverSafeId(draft.fromYear)}`;
    const snapshot = buildYearEndSnapshot(draft);
    storeLocalRolloverSnapshot(snapshot, rolloverId);
    if (FIREBASE_ENABLED && currentSchoolId) {
      await flushPendingCloudWrites();
      if(typeof hasPendingSchoolHubSync==='function'&&hasPendingSchoolHubSync())throw new Error('Resolve pending saves and sync errors before changing the academic year.');
      const appliedClassMappings = Object.fromEntries(Object.entries(draft.classDestinations || {}).filter(([classId]) => draft.appliedClassMappings?.[classId]));
      await safetyCall('applySchoolYearChange', {mode:'rollover',fromYear:draft.fromYear,toYear:draft.toYear,decisions:draft.decisions,expectedRoster:draft.expectedRoster,expectedClasses:draft.expectedClasses,classMappings:appliedClassMappings,expectedTerm:draft.fromTerm});
      await pullCloudData();
      yearRolloverDraft = null;
      loadSettingsForm(); renderStudents(); renderClasses(); renderYearRollover();
      alert('Academic Year Rollover complete. The year-end archive and roster were saved together. Past attendance, grades, supervision checks and lesson observations remain unchanged.');
      return;
    }

    const updatedStudents = rolloverUpdatedStudents(draft);
    const updatedSettings = Object.assign({}, settings, {
      currentYear: draft.toYear,
      currentTerm: 'Term 1',
      attendanceOutOf: '',
      nextTermBegins: '',
      lastYearRollover: {
        id: rolloverId,
        fromYear: draft.fromYear,
        toYear: draft.toYear,
        at: new Date().toISOString(),
        counts
      }
    });

    DB.set(KEYS.students, updatedStudents, {skipCloudSync:true});
    DB.set(KEYS.settings, updatedSettings, {skipCloudSync:true});
    auditAction('rollover', 'academicYear', rolloverId,
      `Academic year rollover ${draft.fromYear} → ${draft.toYear}: ${counts.promote} promoted, ${counts.repeat} repeated, ${counts.graduate} completed, ${counts.leave} leaving`);

    yearRolloverDraft = null;
    loadSettingsForm();
    renderStudents();
    renderClasses();
    renderYearRollover();
    alert(`Academic Year Rollover complete.\n\n${draft.fromYear} → ${draft.toYear} · Term 1\nPromoted: ${counts.promote}\nRepeated: ${counts.repeat}\nCompleted: ${counts.graduate}\nLeaving: ${counts.leave}\n\nPast attendance, grades, supervision checks and lesson observations remain unchanged.`);
  } catch (error) {
    console.error('Academic year rollover failed:', error);
    alert('The rollover was NOT completed.\n\nA local year-end snapshot was preserved before changes were attempted.\n\n' + (error.message || error));
    if (applyBtn) { applyBtn.disabled = false; applyBtn.textContent = 'Apply Rollover'; }
  }
}

const openYearRolloverBtn = document.getElementById('openYearRolloverBtn');
if (openYearRolloverBtn) {
  openYearRolloverBtn.addEventListener('click', () => {
    if (!requireHeadTeacher('start an academic year rollover')) return;
    const settings = DB.get(KEYS.settings, {});
    if (!String(settings.currentYear || '').trim()) {
      alert('Set the current Academic Year in Setup before starting rollover.');
      return;
    }
    if (!nextAcademicYearLabel(settings.currentYear)) {
      alert('Set the current Academic Year in the consecutive YYYY/YYYY format before starting rollover.');
      return;
    }
    if (!['Term 1','Term 2','Term 3'].includes(settings.currentTerm)) {
      alert('Choose the current term in Setup before starting rollover.');
      return;
    }
    if (!DB.get(KEYS.classes, []).length || !rolloverStudents().length) {
      alert('Add classes and active students before starting rollover.');
      return;
    }
    if (yearRolloverDraft) {
      const decided = Object.values(yearRolloverDraft.decisions || {}).some(d => d && d.decision);
      if (!confirm(decided ? 'Start over and discard the current rollover decisions? No school records have been changed.' : 'Start a new rollover review? The current review will be replaced.')) return;
    }
    yearRolloverDraft = buildYearRolloverDraft();
    renderYearRollover();
    document.getElementById('yearRolloverWorkspace')?.scrollIntoView({behavior:'smooth', block:'start'});
  });
}



/* ---------- v40 Year-End emergency restore ---------- */
let pendingYearEndRestore = null;

function parseYearEndBackupFile(text) {
  let parsed;
  try { parsed = JSON.parse(String(text || '')); }
  catch (e) { throw new Error('This file is not valid JSON.'); }

  if (!parsed || parsed.app !== 'AlatiphA SchoolHub' || parsed.type !== 'academic-year-rollover' || !parsed.data) {
    throw new Error('This is not a SchoolHub Year-End Rollover backup.');
  }
  if (!parsed.fromYear || !parsed.toYear) {
    throw new Error('The rollover year information is missing from this backup.');
  }
  if (!Array.isArray(parsed.data.students) || !Array.isArray(parsed.data.classes) ||
      !parsed.data.settings || typeof parsed.data.settings !== 'object') {
    throw new Error('This Year-End backup is incomplete.');
  }
  if (parsed.schoolId && currentSchoolId && String(parsed.schoolId) !== String(currentSchoolId)) {
    throw new Error('This backup belongs to a different SchoolHub school.');
  }
  return parsed;
}

function yearEndRestoreCounts(snapshot) {
  const data = snapshot.data || {};
  return {
    students: Array.isArray(data.students) ? data.students.length : 0,
    classes: Array.isArray(data.classes) ? data.classes.length : 0,
    grades: data.grades && typeof data.grades === 'object' ? Object.keys(data.grades).length : 0,
    attendance: data.attendance && typeof data.attendance === 'object' ? Object.keys(data.attendance).length : 0,
    remarks: data.remarks && typeof data.remarks === 'object' ? Object.keys(data.remarks).length : 0
  };
}

function renderYearEndRestorePreview() {
  const host = document.getElementById('yearRolloverRestorePreview');
  if (!host) return;
  if (!pendingYearEndRestore) {
    host.classList.add('hidden');
    host.innerHTML = '';
    return;
  }

  const snapshot = pendingYearEndRestore;
  const counts = yearEndRestoreCounts(snapshot);
  const created = snapshot.createdAt ? new Date(snapshot.createdAt) : null;
  const createdText = created && !Number.isNaN(created.getTime()) ? created.toLocaleString() : 'Unknown';
  const currentStudents = DB.get(KEYS.students, []);
  const backupIds = new Set(snapshot.data.students.map(s => String(s.id || '')));
  const newerStudents = currentStudents.filter(s => s && s.id && !backupIds.has(String(s.id))).length;

  host.classList.remove('hidden');
  host.innerHTML = `<div class="rollover-restore-card">
    <div class="rollover-restore-head">
      <div>
        <h4>Restore Academic Year</h4>
        <p><strong>${escapeHtml(snapshot.fromYear)} pre-rollover state</strong></p>
      </div>
      <button type="button" id="cancelYearEndRestoreBtn" class="btn-text" data-dismiss-ui>Cancel</button>
    </div>
    <div class="rollover-restore-meta">
      <div><span>Backup created</span><strong>${escapeHtml(createdText)}</strong></div>
      <div><span>Rollover target</span><strong>${escapeHtml(snapshot.toYear)}</strong></div>
      <div><span>Students in backup</span><strong>${counts.students}</strong></div>
      <div><span>Classes</span><strong>${counts.classes}</strong></div>
    </div>
    <p class="rollover-restore-explain">
      This emergency restore reverses the <strong>rollover changes</strong>: it restores each backed-up student's
      pre-rollover class/enrolment record and restores the school settings from the backup.
      Grades, attendance, remarks, staff, subjects, classes and calendar records are not deleted or replaced because
      the rollover itself does not rewrite them.
    </p>
    ${newerStudents ? `<p class="hint">${newerStudents} student record${newerStudents === 1 ? '' : 's'} created after this backup will be kept to avoid data loss.</p>` : ''}
    <div class="rollover-restore-stats">
      <span>${counts.grades} grade set${counts.grades === 1 ? '' : 's'} preserved in the backup</span>
      <span>${counts.attendance} attendance record${counts.attendance === 1 ? '' : 's'} preserved</span>
      <span>${counts.remarks} remark set${counts.remarks === 1 ? '' : 's'} preserved</span>
    </div>
    <div class="rollover-restore-actions">
      <button type="button" id="applyYearEndRestoreBtn" class="btn-primary">Restore Pre-Rollover State</button>
    </div>
  </div>`;

  document.getElementById('cancelYearEndRestoreBtn')?.addEventListener('click', () => {
    pendingYearEndRestore = null;
    const input = document.getElementById('restoreYearEndBackupInput');
    if (input) input.value = '';
    renderYearEndRestorePreview();
  });
  document.getElementById('applyYearEndRestoreBtn')?.addEventListener('click', applyYearEndEmergencyRestore);
}

function preserveBeforeEmergencyRestore() {
  const snapshot = {
    app:'AlatiphA SchoolHub',
    type:'pre-emergency-restore',
    createdAt:new Date().toISOString(),
    schoolId:currentSchoolId || '',
    data:{
      settings:DB.get(KEYS.settings, {}),
      students:DB.get(KEYS.students, [])
    }
  };
  const key = ns(`arc_pre_emergency_restore_${Date.now()}`);
  try { localStorage.setItem(key, JSON.stringify(snapshot)); }
  catch (e) { throw new Error('Could not preserve the pre-restore snapshot. Free device storage before retrying.'); }
}

function mergedStudentsForEmergencyRestore(snapshotStudents) {
  const current = DB.get(KEYS.students, []);
  const backupMap = new Map((snapshotStudents || []).filter(s => s && s.id).map(s => [String(s.id), s]));
  const restored = [];
  const seen = new Set();

  current.forEach(student => {
    const id = String(student && student.id || '');
    if (!id) return;
    if (backupMap.has(id)) restored.push(JSON.parse(JSON.stringify(backupMap.get(id))));
    else restored.push(student); // never delete students added after the backup
    seen.add(id);
  });
  backupMap.forEach((student, id) => {
    if (!seen.has(id)) restored.push(JSON.parse(JSON.stringify(student)));
  });
  return restored;
}

async function applyYearEndEmergencyRestore() {
  if (!pendingYearEndRestore || !requireHeadTeacher('restore a Year-End backup')) return;
  const snapshot = pendingYearEndRestore;
  const button = document.getElementById('applyYearEndRestoreBtn');
  const currentSettings = DB.get(KEYS.settings, {});
  const backupSettings = snapshot.data.settings || {};
  const currentYear = String(currentSettings.currentYear || '');
  const expectedPostRolloverYear = String(snapshot.toYear || '');

  if (FIREBASE_ENABLED && currentSchoolId && (cloudHydrationInProgress || !sessionDataReady)) {
    alert('School data is still synchronizing. Wait for sync to finish and try again.');
    return;
  }

  const yearWarning = currentYear && currentYear !== expectedPostRolloverYear
    ? `\n\nYour current Academic Year is ${currentYear}, while this backup was prepared for a rollover to ${expectedPostRolloverYear}.`
    : '';

  if (!confirm(`Restore the school to its pre-rollover roster/settings for ${snapshot.fromYear}?${yearWarning}\n\nNo grades, attendance, remarks, staff, classes, subjects or calendar records will be deleted.`)) return;

  if (button) { button.disabled = true; button.textContent = 'Restoring…'; }

  try {
    preserveBeforeEmergencyRestore();
    if (FIREBASE_ENABLED && currentSchoolId) {
      await flushPendingCloudWrites();
      if(typeof hasPendingSchoolHubSync==='function'&&hasPendingSchoolHubSync())throw new Error('Resolve pending saves and sync errors before restoring a year-end backup.');
      const safeSnapshot = JSON.parse(JSON.stringify(snapshot));
      safeSnapshot.data.students = stripImagesForCloud('students', safeSnapshot.data.students);
      safeSnapshot.data.settings = stripImagesForCloud('settings', safeSnapshot.data.settings);
      await safetyCall('applySchoolYearChange', {mode:'restore',snapshot:safeSnapshot,expectedYear:currentYear});
      await pullCloudData();
      pendingYearEndRestore = null;
      loadSettingsForm(); renderClasses(); renderStudents(); renderYearRollover(); renderYearEndRestorePreview();
      alert('Year-End emergency restore complete. The archive and roster were saved atomically.');
      return;
    }

    const restoredStudents = mergedStudentsForEmergencyRestore(snapshot.data.students || []);
    const restoredSettings = JSON.parse(JSON.stringify(backupSettings));

    // Only after every cloud batch succeeds do we change the active browser.
    DB.set(KEYS.students, restoredStudents, {skipCloudSync:true});
    DB.set(KEYS.settings, restoredSettings, {skipCloudSync:true});

    auditAction('restore', 'academicYear', `restore_${rolloverSafeId(snapshot.fromYear)}`,
      `Restored pre-rollover student roster/settings for ${snapshot.fromYear}`);

    pendingYearEndRestore = null;
    const input = document.getElementById('restoreYearEndBackupInput');
    if (input) input.value = '';
    loadSettingsForm();
    renderClasses();
    renderStudents();
    renderYearRollover();
    renderYearEndRestorePreview();

    alert(`Year-End emergency restore complete.\n\nAcademic Year restored: ${snapshot.fromYear}\nBacked-up student enrolment/class records restored: ${snapshot.data.students.length}\n\nNo grades, attendance, remarks, staff, classes, subjects or calendar records were deleted.`);
  } catch (error) {
    console.error('Year-End emergency restore failed:', error);
    alert('The emergency restore did not complete.\n\nNo local SchoolHub data was replaced. You can safely retry using the same Year-End backup.\n\n' + (error.message || error));
    if (button) { button.disabled = false; button.textContent = 'Restore Pre-Rollover State'; }
  }
}

const restoreYearEndBackupBtn = document.getElementById('restoreYearEndBackupBtn');
const restoreYearEndBackupInput = document.getElementById('restoreYearEndBackupInput');

if (restoreYearEndBackupBtn && restoreYearEndBackupInput) {
  restoreYearEndBackupBtn.addEventListener('click', () => {
    if (!requireHeadTeacher('restore a Year-End backup')) return;
    restoreYearEndBackupInput.value = '';
    restoreYearEndBackupInput.click();
  });

  restoreYearEndBackupInput.addEventListener('change', event => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    if (file.size > 50 * 1024 * 1024) {
      alert('That backup is too large to restore safely in the browser.');
      event.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      try {
        pendingYearEndRestore = parseYearEndBackupFile(reader.result);
        renderYearEndRestorePreview();
        document.getElementById('yearRolloverRestorePreview')?.scrollIntoView({behavior:'smooth', block:'start'});
      } catch (error) {
        pendingYearEndRestore = null;
        renderYearEndRestorePreview();
        alert(error.message || 'Unable to read this Year-End backup.');
        event.target.value = '';
      }
    };
    reader.onerror = () => {
      alert('Unable to read this Year-End backup file.');
      event.target.value = '';
    };
    reader.readAsText(file);
  });
}


/* ---------- Backup & Restore ---------- */
function validateCoreBackupForImport(parsed, context) {
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(parsed) || parsed.app !== 'AlatiphA SchoolHub' || !object(parsed.data)) throw new Error('Choose a valid AlatiphA SchoolHub core-record backup.');
  if (parsed.type && parsed.type !== 'core-school-records') throw new Error('Use the dedicated recovery tool for this backup type.');
  if (context.cloud) {
    if (!context.head || !context.ready || !context.online || !context.schoolId) throw new Error('Restore requires the active Head Teacher with the school loaded online.');
    if (!parsed.schoolId) throw new Error('This older backup has no school identity. Do not import it into a live school; review it in a separate guest test workspace.');
    if (String(parsed.schoolId) !== String(context.schoolId)) throw new Error('This backup belongs to a different school.');
  }
  const arrays = ['classes','subjects','students','staff'];
  for (const field of arrays) if (Object.hasOwn(parsed.data,field)) {
    const rows=parsed.data[field];if (!Array.isArray(rows)) throw new Error('Invalid backup '+field+'.');
    const ids=new Set();for(const row of rows){if(!object(row)||typeof row.id!=='string'||!row.id||row.id.includes('/')||ids.has(row.id))throw new Error('Invalid or duplicate record in '+field+'.');ids.add(row.id);}
  }
  for (const field of ['settings','grades','attendance','teacherAttendance','schoolCalendar','remarks']) if (Object.hasOwn(parsed.data,field) && !object(parsed.data[field])) throw new Error('Invalid backup '+field+'.');
  if (!Object.keys(parsed.data).some(field=>[...arrays,'settings','grades','attendance','teacherAttendance','schoolCalendar','remarks'].includes(field))) throw new Error('No core school records found in this backup.');
  return parsed.data;
}

document.getElementById('exportBackupBtn').addEventListener('click', () => {
  if (!requireHeadTeacher('export a school backup')) return;
  if (FIREBASE_ENABLED && !isActiveGuest() && (!sessionDataReady || cloudHydrationInProgress)) { alert('Wait for the school to finish loading before exporting.'); return; }
  const payload = {
    type: 'core-school-records',
    schoolId: isActiveGuest() ? null : currentSchoolId,
    scope: 'Core school records only; excludes FIS, inventory, supervision, notifications and cloud image binaries.',
    app: 'AlatiphA SchoolHub',
    exportedAt: new Date().toISOString(),
    version: APP_VERSION,
    data: {
      settings: DB.get(KEYS.settings, {}),
      classes: DB.get(KEYS.classes, []),
      subjects: DB.get(KEYS.subjects, []),
      students: DB.get(KEYS.students, []),
      grades: DB.get(KEYS.grades, {}),
      attendance: DB.get(KEYS.attendance, {}),
      teacherAttendance: DB.get(KEYS.teacherAttendance, {}),
      schoolCalendar: DB.get(KEYS.schoolCalendar, {}),
      remarks: DB.get(KEYS.remarks, {}),
      staff: DB.get(KEYS.staff, [])
    }
  };
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const dateStr = payload.exportedAt.slice(0, 10);
  a.href = url;
  a.download = `SchoolHub-backup-${dateStr}.json`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});

document.getElementById('importBackupInput').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  if (!requireHeadTeacher('import a school backup')) { e.target.value = ''; return; }
  if (file.size > 50 * 1024 * 1024) { alert('That backup is too large to import safely.'); e.target.value = ''; return; }
  const importOwner = { uid: currentUid, school: currentSchoolId, generation: sessionGeneration };
  const reader = new FileReader();
  reader.onload = () => {
    if (importOwner.uid !== currentUid || importOwner.school !== currentSchoolId || importOwner.generation !== sessionGeneration) { alert('Your account or school changed. Select the backup again.'); e.target.value = ''; return; }
    let parsed;
    try {
      parsed = JSON.parse(reader.result);
    } catch (err) {
      alert('That file is not a valid backup (invalid JSON).');
      e.target.value = '';
      return;
    }
    try { validateCoreBackupForImport(parsed, {cloud:FIREBASE_ENABLED && !isActiveGuest(),head:isHeadTeacher(),ready:sessionDataReady && !cloudHydrationInProgress,online:navigator.onLine !== false && !offlineAuthenticatedMode,schoolId:currentSchoolId}); }
    catch(error) { alert(error.message); e.target.value=''; return; }
    const ok = confirm('This imports backed-up core records on this device and queues supported school changes. It is not a complete cloud restore: FIS, inventory, supervision, notifications and cloud image files are excluded, and cloud records missing from the backup are not automatically deleted. Continue?');
    if (!ok) { e.target.value = ''; return; }
    if (currentSchoolId && !backupLocalSchoolData('before-core-backup-import')) { alert('Import stopped: the recovery snapshot could not be saved.'); e.target.value=''; return; }
    const d = parsed.data;
    if (d.settings) DB.set(KEYS.settings, d.settings);
    if (d.classes) DB.set(KEYS.classes, d.classes);
    if (d.subjects) DB.set(KEYS.subjects, d.subjects);
    if (d.students) DB.set(KEYS.students, d.students);
    if (d.grades) DB.set(KEYS.grades, d.grades);
    if (d.attendance) DB.set(KEYS.attendance, d.attendance);
    if (d.teacherAttendance) DB.set(KEYS.teacherAttendance, d.teacherAttendance);
    if (d.schoolCalendar) DB.set(KEYS.schoolCalendar, d.schoolCalendar);
    if (d.remarks) DB.set(KEYS.remarks, d.remarks);
    if (d.staff) DB.set(KEYS.staff, d.staff);
    auditAction('restore', 'backup', 'local', 'Restored a local backup');
    alert('Core records imported locally. After reloading, review pending uploads and confirmed school records. This did not restore the excluded ledgers.');
    location.reload();
  };
  reader.readAsText(file);
});

/* ---------- Classes ---------- */
let editingClassId = null;

function rowActionIcon(action, className, attribute, value, itemLabel, extraAttributes = '') {
  const icons = {
    view: '<path d="M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    delete: '<path d="M4 7h16M10 7V4h4v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
    disable: '<circle cx="12" cy="12" r="9"/><path d="M12 3v9M8 16l8-8"/>',
    reactivate: '<path d="M20 11a8 8 0 1 1-3-6M20 4v5h-5"/>',
    remove: '<circle cx="9" cy="8" r="3"/><path d="M3 20c0-4 2-6 6-6 2 0 3.5.5 4.5 1.5M16 17h6"/>'
  };
  const verb = { view: 'View', edit: 'Edit', delete: 'Delete', disable: 'Disable', reactivate: 'Reactivate', remove: 'Remove' }[action];
  const label = `${verb} ${itemLabel}`;
  return `<button type="button" class="row-icon-action ${className}" ${attribute}="${escapeHtml(value)}" ${extraAttributes} aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}" data-tip="${escapeHtml(label)}"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[action]}</svg><span class="row-icon-label" aria-hidden="true">${verb}</span></button>`;
}

function classLevelLabel(level) { return level === 'early-years' ? 'Nursery / Kindergarten' : level === 'jhs' ? 'JHS' : 'Primary'; }
function renderClassSubjectChoices(host, level, selectedIds) {
  if (!host) return;
  if (level === 'early-years') {
    const subjects = sortSubjectsByOrder(DB.get(KEYS.subjects, []));
    const defaults = EARLY_YEARS_SUBJECTS.map(name => subjects.find(subject => subjectNameKey(subject.name) === subjectNameKey(name)) || { id: `default:${name}`, name });
    const choices = [...defaults, ...subjects.filter(subject => !defaults.some(item => item.id === subject.id))];
    const selected = selectedIds ? new Set(selectedIds) : new Set(defaults.map(subject => subject.id));
    host.innerHTML = `<strong>Nursery / KG subjects for this class</strong><p class="hint">The four usual subjects are selected by default. Untick any you do not teach, or add a name in Subjects and tick it here. All selected subjects need complete scores for an aggregate. Missing default subjects are added when you save.</p><div class="class-subject-checklist">${choices.map(subject => `<label><input type="checkbox" value="${escapeHtml(subject.id)}" ${selected.has(subject.id) ? 'checked' : ''}> ${escapeHtml(subject.name)}</label>`).join('')}</div>`;
    return;
  }
  const subjects = sortSubjectsByOrder(DB.get(KEYS.subjects, [])).filter(subject => !subject.earlyYearsOnly);
  const selected = selectedIds ? new Set(selectedIds) : new Set(subjects.map(subject => subject.id));
  host.innerHTML = `<strong>${level === 'jhs' ? 'JHS' : 'Primary'} subjects for this class</strong><p class="hint">Select the subjects this class studies. Add missing names in Subjects first. Six completed results are needed for an aggregate and class position.</p><div class="class-subject-checklist">${subjects.map(subject => `<label><input type="checkbox" value="${escapeHtml(subject.id)}" ${selected.has(subject.id) ? 'checked' : ''}> ${escapeHtml(subject.name)}</label>`).join('') || '<p>Add subjects in the Subjects tab first.</p>'}</div>`;
}
function selectedClassSubjectIds(form, level) {
  return [...form.querySelectorAll('.class-subject-choices input:checked')].map(input => input.value);
}
function resolveClassSubjectIds(ids) {
  const subjects = DB.get(KEYS.subjects, []);
  let added = false;
  const resolved = ids.map(id => {
    if (!id.startsWith('default:')) return id;
    const name = id.slice('default:'.length);
    let subject = subjects.find(item => subjectNameKey(item.name) === subjectNameKey(name));
    if (!subject) { subject = { id: uid(), name, order: subjects.length, earlyYearsOnly: true }; subjects.push(subject); added = true; }
    return subject.id;
  });
  if (added) DB.set(KEYS.subjects, subjects);
  return resolved;
}
function saveClassSubjectSet(item, level, ids) {
  const settings = DB.get(KEYS.settings, {});
  item.level = level;
  item.subjectIds = ids;
  if (settings.currentTerm && settings.currentYear) {
    item.subjectSets = { ...(item.subjectSets || {}), [classSubjectPeriodKey(settings.currentTerm, settings.currentYear)]: { level, ids } };
  }
}
function confirmClassSubjectChange(item, nextIds) {
  const settings = DB.get(KEYS.settings, {});
  const previousIds = subjectsForClass(item.id, settings.currentTerm, settings.currentYear).map(subject => subject.id);
  const removed = previousIds.filter(id => !nextIds.includes(id));
  if (!removed.length) return true;
  const classGrades = DB.get(KEYS.grades, {})[gradeKey(item.id, settings.currentTerm, settings.currentYear)] || {};
  const hasScores = Object.values(classGrades).some(scores => removed.some(id => subjectEntryHasScore(scores?.[id])));
  if (!hasScores) return true;
  return confirm('Some removed subjects already have scores this term. Their scores will stay saved, but they will no longer appear in this class’s current grades and reports. Continue?');
}

function renderClasses() {
  if (FIREBASE_ENABLED && !sessionDataReady) { const el = document.getElementById('classList'); if (el) el.innerHTML = '<li class="empty">Loading your school workspace…</li>'; return; }
  if (isTeacher()) {
    const list = document.getElementById('classList');
    const classes = getAccessibleClasses();
    list.innerHTML = classes.length ? classes.map(c => `<li><div><strong>${escapeHtml(c.name)}</strong><div class="meta">${DB.get(KEYS.students, []).filter(s => s.classId === c.id).length} student(s) on roll</div></div></li>`).join('') : '<li class="empty">No classes have been assigned to you yet.</li>';
    return;
  }
  fillStaffSelect(document.getElementById('newClassTeacherSelect'), '', true);
  if (document.getElementById('addClassForm')?.classList.contains('hidden')) renderClassSubjectChoices(document.getElementById('newClassSubjectChoices'), document.getElementById('newClassLevel')?.value || 'primary', null);
  const list = document.getElementById('classList');
  const classes = getAccessibleClasses();
  const staffById = {};
  DB.get(KEYS.staff, []).forEach(s => { staffById[s.id] = s; });
  list.innerHTML = '';
  if (!classes.length) { list.innerHTML = '<li class="empty">No classes yet — add one below to get started.</li>'; return; }
  classes.forEach(c => {
    const students = DB.get(KEYS.students, []).filter(s => s.classId === c.id);
    const li = document.createElement('li');
    if (editingClassId === c.id) {
      li.innerHTML = `<div class="edit-row">
        <input type="text" class="edit-class-name" value="${escapeHtml(c.name)}">
        <label>Class Teacher
          <select class="edit-class-teacher"></select>
        </label>
        <label>School level<select class="edit-class-level"><option value="early-years" ${c.level === 'early-years' ? 'selected' : ''}>Nursery / Kindergarten</option><option value="primary" ${!c.level || c.level === 'primary' ? 'selected' : ''}>Primary</option><option value="jhs" ${c.level === 'jhs' ? 'selected' : ''}>JHS</option></select></label>
        <div class="class-subject-choices"></div>
        <div class="edit-actions">
          <button class="save-btn save-class" data-id="${c.id}">Update</button>
          <button class="cancel-btn cancel-class" data-dismiss-ui>Cancel</button>
        </div>
      </div>`;
    } else {
      const teacher = c.classTeacherId ? staffById[c.classTeacherId] : null;
      const teacherPart = teacher ? `Class Teacher: ${escapeHtml(teacher.name)}${isTeacherAccountStaffRole(teacher.role) ? '' : ' · Role needs review'}` : 'Class Teacher: —';
      li.innerHTML = `<div class="class-list-main">
          <strong>${escapeHtml(c.name)}</strong>
          <div class="meta">${students.length} student(s) on roll</div>
          <div class="meta">${classLevelLabel(c.level)} · ${subjectsForClass(c.id).length} subject(s)</div>
          <div class="class-teacher-line">${teacherPart}</div>
        </div>
        <div class="class-list-actions">
          ${rowActionIcon('edit', 'edit-class', 'data-id', c.id, 'class')}
          ${rowActionIcon('delete', 'del-class', 'data-id', c.id, 'class')}
        </div>`;
    }
    list.appendChild(li);
  });
  list.querySelectorAll('.edit-row .edit-class-teacher').forEach(sel => {
    const li = sel.closest('li');
    const classId = li.querySelector('.save-class').dataset.id;
    const c = classes.find(x => x.id === classId);
    fillStaffSelect(sel, c ? c.classTeacherId : '', true);
    const level = li.querySelector('.edit-class-level');
    const choices = li.querySelector('.class-subject-choices');
    renderClassSubjectChoices(choices, level.value, Array.isArray(c?.subjectIds) ? c.subjectIds : null);
    level.addEventListener('change', () => renderClassSubjectChoices(choices, level.value, level.value === (c.level || 'primary') && Array.isArray(c.subjectIds) ? c.subjectIds : null));
  });
  list.querySelectorAll('.edit-class').forEach(btn => {
    btn.addEventListener('click', () => { editingClassId = btn.dataset.id; renderClasses(); });
  });
  list.querySelectorAll('.cancel-class').forEach(btn => {
    btn.addEventListener('click', () => { editingClassId = null; renderClasses(); });
  });
  list.querySelectorAll('.save-class').forEach(btn => {
    btn.addEventListener('click', () => {
      const li = btn.closest('li');
      const name = li.querySelector('.edit-class-name').value.trim();
      if (!name) return;
      const classTeacherId = li.querySelector('.edit-class-teacher').value;
      if (!validClassTeacherSelection(classTeacherId)) return;
      const level = li.querySelector('.edit-class-level').value;
      if (!li.querySelector('.class-subject-choices input:checked')) { alert('Select at least one subject for this class.'); return; }
      const classes = DB.get(KEYS.classes, []);
      const c = classes.find(x => x.id === btn.dataset.id);
      const selectedIds = selectedClassSubjectIds(li, level);
      if (c && !confirmClassSubjectChange(c, selectedIds)) return;
      const ids = resolveClassSubjectIds(selectedIds);
      if (c) { c.name = name; c.classTeacherId = classTeacherId; saveClassSubjectSet(c, level, ids); }
      DB.set(KEYS.classes, classes);
      auditAction('update', 'class', c ? c.id : btn.dataset.id, `Updated class: ${name}`);
      editingClassId = null;
      renderClasses();
    });
  });
  list.querySelectorAll('.del-class').forEach(btn => {
    btn.addEventListener('click', () => deleteRecordsV40('classes', [String(btn.dataset.id)]));
  });
}

const toggleAddClassBtn = document.getElementById('toggleAddClassBtn');
const addClassForm = document.getElementById('addClassForm');
const newClassLevel = document.getElementById('newClassLevel');
if (newClassLevel) {
  const updateChoices = () => renderClassSubjectChoices(document.getElementById('newClassSubjectChoices'), newClassLevel.value, null);
  newClassLevel.addEventListener('change', updateChoices);
  updateChoices();
}
if (toggleAddClassBtn && addClassForm) {
  toggleAddClassBtn.addEventListener('click', () => {
    const open = addClassForm.classList.toggle('hidden') === false;
    toggleAddClassBtn.textContent = open ? 'Collapse' : 'Expand';
    toggleAddClassBtn.setAttribute('aria-expanded', String(open));
    if (open) document.getElementById('newClassName')?.focus();
  });
}

document.getElementById('addClassBtn').addEventListener('click', () => {
  if (!requireHeadTeacher('manage classes')) return;
  const input = document.getElementById('newClassName');
  const name = input.value.trim();
  if (!name) {
    input.focus();
    return;
  }
  const classTeacherId = document.getElementById('newClassTeacherSelect').value;
  if (!validClassTeacherSelection(classTeacherId)) return;
  const level = newClassLevel.value;
  if (!addClassForm.querySelector('.class-subject-choices input:checked')) { alert('Select at least one subject for this class.'); return; }
  const ids = resolveClassSubjectIds(selectedClassSubjectIds(addClassForm, level));
  const classes = DB.get(KEYS.classes, []);
  const record = { id: uid(), name, classTeacherId };
  saveClassSubjectSet(record, level, ids);
  classes.push(record);
  DB.set(KEYS.classes, classes);
  auditAction('create', 'class', classes[classes.length - 1].id, `Created class: ${name}`);
  input.value = '';
  newClassLevel.value = 'primary';
  renderClassSubjectChoices(document.getElementById('newClassSubjectChoices'), 'primary', null);
  if (addClassForm && toggleAddClassBtn) {
    addClassForm.classList.add('hidden');
    toggleAddClassBtn.textContent = 'Expand';
    toggleAddClassBtn.setAttribute('aria-expanded', 'false');
  }
  renderClasses();
});

/* ---------- Students ---------- */
function renderStudentClassSelect() {
  const sel = document.getElementById('studentClassSelect');
  fillClassSelect(sel);
  fillStudentOnboardingClasses();
  renderStudents();
}

function fillStudentOnboardingClasses() {
  const classes = getAccessibleClasses();
  for (const id of ['newStudentClassSelect','bulkStudentClassSelect','studentImportClassSelect']) {
    const sel = document.getElementById(id);
    if (!sel) continue;
    const previous = sel.value;
    sel.innerHTML = '<option value="">Select class</option>' + classes.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('');
    sel.value = classes.some(c => c.id === previous) ? previous : '';
  }
}

function studentClassSelectionKey() {
  return `arc_student_class_selection__${String(currentSchoolId || currentUid || 'local')}`;
}

function fillClassSelect(sel) {
  const classes = getAccessibleClasses();
  const allowAll = sel.id === 'studentClassSelect' && !isTeacher();
  const prev = sel.value;
  let saved = '';
  try { saved = localStorage.getItem(studentClassSelectionKey()) || ''; } catch (e) {}
  sel.innerHTML = classes.length
    ? '<option value="" disabled>Select class</option>' + (allowAll ? '<option value="__all__">All classes</option>' : '') + classes.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('')
    : '<option value="">No assigned classes</option>';
  const valid = value => allowAll && value === '__all__' && classes.length > 0 || classes.some(c => c.id === value);
  const wanted = valid(prev) ? prev : (valid(saved) ? saved : (classes[0]?.id || ''));
  if (wanted) sel.value = wanted;
}

let editingStudentId = null;

// Keep the named person in view after a tall edit form is replaced by a row.
function settleRecordRow(listId, recordId, mode) {
  const list = document.getElementById(listId);
  const row = Array.from(list?.querySelectorAll('li[data-record-id]') || []).find(item => item.dataset.recordId === String(recordId));
  if (!row) {
    if (mode === 'saved' && list) {
      const count = document.getElementById(listId === 'studentList' ? 'studentSearchCount' : 'staffTableCount');
      if (count) count.textContent += ' · Updated record is outside this search or class filter.';
      list.scrollIntoView({ block: 'start', behavior: 'auto' });
    }
    return;
  }
  const show = () => {
    if (!row.isConnected) return;
    row.scrollIntoView({ block: 'start', behavior: 'auto' });
    const target = mode === 'edit' ? row.querySelector('.edit-student-name, .edit-staff-name') : row;
    if (target === row) row.tabIndex = -1;
    target?.focus({ preventScroll: true });
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(show);
  else setTimeout(show, 0);
}

function calculateStudentAge(dob) {
  if (!dob) return '';
  const parts = String(dob).split('-').map(Number);
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return '';
  const birth = new Date(parts[0], parts[1] - 1, parts[2]);
  if (Number.isNaN(birth.getTime())) return '';
  const today = new Date();
  let age = today.getFullYear() - birth.getFullYear();
  const beforeBirthday = today.getMonth() < birth.getMonth() || (today.getMonth() === birth.getMonth() && today.getDate() < birth.getDate());
  if (beforeBirthday) age--;
  return age >= 0 ? String(age) : '';
}

function buildStudentClassSummary(classes, students, staff) {
  const count = () => ({ male:0, female:0, unknown:0, total:0 });
  const add = (counts, student) => {
    const sex = String(student.gender || '').trim().toLowerCase();
    counts[sex === 'm' || sex === 'male' ? 'male' : sex === 'f' || sex === 'female' ? 'female' : 'unknown']++;
    counts.total++;
  };
  const teachers = new Map(staff.map(person => [person.id, person.name || 'Not assigned']));
  const rows = classes.map(cls => ({ id:cls.id, name:cls.name, teacher:teachers.get(cls.classTeacherId) || 'Not assigned', ...count() }));
  const byClass = new Map(rows.map(row => [row.id, row]));
  const total = count(), graduates = count();
  for (const student of students) {
    const row = byClass.get(student.classId);
    if (!row) continue;
    if (student.enrollmentStatus === 'graduated') { add(graduates, student); continue; }
    if (student.isActive === false || student.enrollmentStatus === 'left') continue;
    add(row, student); add(total, student);
  }
  return { rows, total, graduates, showUnknown:total.unknown > 0 };
}

function renderStudentClassSummary() {
  const panel = document.getElementById('studentClassSummaryContent');
  if (!panel) return;
  const teacherView = isTeacher();
  const heading = document.getElementById('studentSummaryHeading');
  if (heading) heading.textContent = teacherView ? 'Student summary' : 'Class enrolment summary';
  if (FIREBASE_ENABLED && !sessionDataReady) { panel.textContent = 'Loading your school workspace…'; return; }
  const classes = getAccessibleClasses();
  if (!classes.length) { panel.textContent = 'No accessible classes yet.'; return; }
  const model = buildStudentClassSummary(classes, getAccessibleStudents({includeInactive:true}), DB.get(KEYS.staff, []));
  if (teacherView) {
    const counts = model.total;
    const maleEnd = counts.total ? counts.male / counts.total * 100 : 0;
    const femaleEnd = counts.total ? (counts.male + counts.female) / counts.total * 100 : 0;
    const chart = counts.total ? 'conic-gradient(#287ca0 0% ' + maleEnd + '%, #a0497b ' + maleEnd + '% ' + femaleEnd + '%, #9a741d ' + femaleEnd + '% 100%)' : 'var(--rule)';
    panel.innerHTML = '<p class="hint">Current pupils in your assigned classes. Counts are independent of the search and class selection.</p><div class="student-summary-chart-layout"><div class="student-summary-pie" role="img" aria-label="Pupil distribution: ' + counts.male + ' male, ' + counts.female + ' female, ' + counts.unknown + ' sex not set. Total ' + counts.total + '." style="background:' + chart + '"></div><dl class="student-summary-chart-key"><div><dt><span class="summary-swatch summary-male" aria-hidden="true"></span>Males</dt><dd>' + counts.male + '</dd></div><div><dt><span class="summary-swatch summary-female" aria-hidden="true"></span>Females</dt><dd>' + counts.female + '</dd></div><div><dt><span class="summary-swatch summary-unknown" aria-hidden="true"></span>Sex not set</dt><dd>' + counts.unknown + '</dd></div><div class="student-summary-chart-total"><dt>Total pupils</dt><dd>' + counts.total + '</dd></div></dl></div>' + (counts.total ? '' : '<p class="hint">No current pupils in your assigned classes yet.</p>');
    return;
  }
  const cells = row => '<td>' + row.male + '</td><td>' + row.female + '</td>' + (model.showUnknown ? '<td>' + row.unknown + '</td>' : '') + '<td class="student-summary-total">' + row.total + '</td>';
  panel.innerHTML = '<p class="hint">Current pupils in your accessible classes. Counts are independent of the search and class selection.</p>' +
    '<div class="student-summary-scroll" role="region" aria-label="Class enrolment summary table" tabindex="0"><table class="student-summary-table"><caption>Class enrolment summary</caption><thead><tr><th scope="col">Class</th><th scope="col">Class Teacher</th><th scope="col">Males</th><th scope="col">Females</th>' + (model.showUnknown ? '<th scope="col">Sex not set</th>' : '') + '<th scope="col">Total</th></tr></thead><tbody>' +
    model.rows.map(row => '<tr><th scope="row">' + escapeHtml(row.name) + '</th><td>' + escapeHtml(row.teacher) + '</td>' + cells(row) + '</tr>').join('') +
    '</tbody><tfoot><tr class="student-summary-current"><th scope="row" colspan="2">Total current pupils</th>' + cells(model.total) + '</tr></tfoot></table></div><p class="hint student-summary-scroll-hint">Swipe sideways to see all columns. Class names stay visible.</p>';
}

function renderStudents() {
  const renderStarted = typeof performance !== 'undefined' ? performance.now() : 0;
  installStudentTabUpgrade();
  renderStudentClassSummary();
  const count = document.getElementById('studentSearchCount');
  const updateCount = (visible, total) => { if (count) count.textContent = total ? 'Showing ' + Math.min(visible, total) + ' of ' + total + ' students in selected results' : ''; };
  const updatePagination = (total, visible) => {
    const pagination = document.getElementById('studentListPagination');
    const status = document.getElementById('studentListPaginationStatus');
    const more = document.getElementById('studentListMoreBtn');
    if (pagination) pagination.hidden = total <= visible;
    if (status) status.textContent = total > visible ? 'Showing ' + visible + ' of ' + total + ' students.' : '';
    if (more) { more.hidden = total <= visible; more.textContent = 'Show ' + Math.min(STUDENT_RESULTS_PAGE_SIZE, Math.max(0, total - visible)) + ' more students'; }
  };
  updateCount(0, 0);
  if (FIREBASE_ENABLED && !sessionDataReady) { const el = document.getElementById('studentList'); if (el) el.innerHTML = '<li class="empty">Loading your school workspace…</li>'; updatePagination(0, 0); return; }
  const sel = document.getElementById('studentClassSelect');
  fillClassSelect(sel);
  const query = document.getElementById('studentSearchInput').value.trim().toLowerCase();
  const searchMode = query.length > 0;
  const list = document.getElementById('studentList');
  list.innerHTML = '';

  const classId = sel.value;
  if (classId && classId !== '__all__' && !requireClassAccess(classId)) { list.innerHTML = '<li class="empty">You do not have access to this class.</li>'; updatePagination(0, 0); return; }
  if (!classId) { list.innerHTML = '<li class="empty">Add a class first.</li>'; updatePagination(0, 0); return; }
  const students = currentStudentTableRows();
  const editingIndex = students.findIndex(st => st.id === editingStudentId);
  if (editingIndex >= studentListVisibleCount) studentListVisibleCount = editingIndex + 1;
  const pageStudents = students.slice(0, studentListVisibleCount);
  updateCount(pageStudents.length, students.length);
  updatePagination(students.length, pageStudents.length);
  if (!students.length) { list.innerHTML = searchMode ? '<li class="empty">No students in the selected classes match your search.</li>' : '<li class="empty">No students yet — add one below.</li>'; return; }

  pageStudents.forEach(st => {
    const li = document.createElement('li');
    li.dataset.recordId = String(st.id);
    if (editingStudentId === st.id) {
      const photoPreview = st.photo
        ? `<img src="${st.photo}" alt="" class="edit-photo-preview">
           <button type="button" class="btn-text remove-student-photo" data-id="${st.id}">Remove photo</button>`
        : '';
      li.innerHTML = `<div class="edit-row">
        <label>Full name <span class="required-mark">*</span>
          <input type="text" class="edit-student-name" value="${escapeHtml(st.name)}" placeholder="Full name" required>
        </label>
        <label>Sex <span class="required-mark">*</span>
          <select class="edit-student-gender" required>
            <option value="">Select sex</option>
            <option value="M" ${st.gender === 'M' ? 'selected' : ''}>Male</option>
            <option value="F" ${st.gender === 'F' ? 'selected' : ''}>Female</option>
          </select>
        </label>
        <div class="student-dob-age-grid">
          <label>Date of Birth <span class="required-mark">*</span>
            <input type="date" class="edit-student-dob" value="${st.dob ? escapeHtml(st.dob) : ''}" required>
          </label>
          <label>Age
            <input type="text" class="edit-student-age" value="${escapeHtml(calculateStudentAge(st.dob))}" placeholder="Auto" readonly>
          </label>
        </div>
        <label>Class<select class="edit-student-class">${getAccessibleClasses().map(c => `<option value="${escapeHtml(c.id)}" ${c.id === st.classId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`).join('')}</select></label>
        <input type="text" class="edit-student-id" value="${st.admissionId ? escapeHtml(st.admissionId) : ''}" placeholder="Student ID (optional)">
        <label>Disability
          <select class="edit-student-disability">
            ${disabilityOptions(studentDisability(st))}
          </select>
        </label>
        ${studentDisability(st) === 'Yes' ? '<p class="hint">Earlier record says Yes. Please choose the correct category when you know it.</p>' : ''}
        <label>Parent/Guardian
          <input type="text" class="edit-student-guardian" value="${st.guardianName ? escapeHtml(st.guardianName) : ''}" placeholder="Parent/Guardian">
        </label>
        <label>Parent/Guardian phone (optional)
          <input type="tel" class="edit-student-phone" value="${st.parentPhone ? escapeHtml(st.parentPhone) : ''}" placeholder="Phone number for WhatsApp">
        </label>
        <label>Parent/Guardian Email (optional)
          <input type="email" class="edit-student-parent-email" value="${st.parentEmail ? escapeHtml(st.parentEmail) : ''}" maxlength="254" autocomplete="email" placeholder="parent@example.com">
        </label>
        <label>House No. / GhanaPost GPS
          <input type="text" class="edit-student-house-gps" value="${st.houseGps ? escapeHtml(st.houseGps) : ''}" placeholder="e.g. House 12 / NT-123-4567">
        </label>
        <button type="button" class="btn-secondary move-guardian-phone" hidden>Move to Parent/Guardian phone</button>
        ${photoPreview}
        <label>Passport Photo
          <input type="file" class="edit-student-photo-input" accept="image/*" data-student="${st.id}">
        </label>
        ${imageUploadHelpHtml()}
        <div class="edit-actions">
          <button class="save-btn save-student" data-id="${st.id}">Update</button>
          <button class="cancel-btn cancel-student" data-dismiss-ui>Cancel</button>
        </div>
      </div>`;
      const phone = li.querySelector('.edit-student-phone');
      const address = li.querySelector('.edit-student-house-gps');
      const move = li.querySelector('.move-guardian-phone');
      const updateMove = () => {
        move.hidden = !guardianPhoneInAddress(phone.value, address.value);
      };
      phone.addEventListener('input', updateMove);
      address.addEventListener('input', updateMove);
      move.addEventListener('click', () => {
        if (!guardianPhoneInAddress(phone.value, address.value)) return;
        phone.value = address.value.trim();
        address.value = '';
        updateMove();
        phone.focus();
      });
      updateMove();
    } else {
      const idPart = st.admissionId ? ` · ID ${escapeHtml(st.admissionId)}` : ' · ID not set';
      li.innerHTML = `<div class="student-list-main">
          <div class="student-list-identity">
            ${st.photo ? `<img src="${escapeHtml(st.photo)}" alt="" class="student-list-photo">` : `<span class="student-list-photo student-list-photo-empty" aria-hidden="true">${escapeHtml((st.name || '?').charAt(0).toUpperCase())}</span>`}
            <div class="student-list-copy">
              <strong>${escapeHtml(st.name || 'Unnamed student')}</strong>
              <div class="meta">${escapeHtml(st.gender || 'Sex not set')}${idPart}</div>
            </div>
          </div>
        </div>
        <div class="student-list-actions">
          ${rowActionIcon('view', 'view-student', 'data-id', st.id, 'student')}
          ${rowActionIcon('edit', 'edit-student', 'data-id', st.id, 'student')}
          ${rowActionIcon('delete', 'del-student', 'data-id', st.id, 'student')}
        </div>`;
    }
    list.appendChild(li);
  });
  list.querySelectorAll('.view-student').forEach(btn => {
    btn.addEventListener('click', () => showStudentDetails(btn.dataset.id));
  });
  list.querySelectorAll('.edit-student').forEach(btn => {
    btn.addEventListener('click', () => { editingStudentId = btn.dataset.id; renderStudents(); settleRecordRow('studentList', editingStudentId, 'edit'); });
  });
  list.querySelectorAll('.cancel-student').forEach(btn => {
    btn.addEventListener('click', () => { const id = editingStudentId; editingStudentId = null; renderStudents(); settleRecordRow('studentList', id, 'cancel'); });
  });
  list.querySelectorAll('.edit-student-dob').forEach(input => {
    input.addEventListener('input', () => {
      const row = input.closest('.edit-row');
      const age = row && row.querySelector('.edit-student-age');
      if (age) age.value = calculateStudentAge(input.value);
    });
    input.addEventListener('change', () => {
      const row = input.closest('.edit-row');
      const age = row && row.querySelector('.edit-student-age');
      if (age) age.value = calculateStudentAge(input.value);
    });
  });
  list.querySelectorAll('.edit-student-photo-input').forEach(input => {
    input.addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file) return;
      const students = DB.get(KEYS.students, []);
      const st = students.find(x => x.id === input.dataset.student);
      if (!st || !requireClassAccess(st.classId)) return;

      const assetPath = schoolAssetPath(file, 'student-photos', st.classId + '/' + st.id);
      const oldStoragePath = st.photoStoragePath || '';
      const cacheKey = imageCacheKey('student', st.id);
      const studentName = st.name || st.id;

      // v36: LOCAL-FIRST TRANSACTION.
      // The browser copy is the operational/reporting copy. Cloud upload is
      // backup/synchronization and must never prevent the local image from
      // being saved. This also prevents a transient Firebase getDownloadURL
      // failure from producing a false upload failure.
      try {
        const dataUrl = await fileToDataUrl(file);
        if (!isDataImage(dataUrl)) throw new Error('The selected file is not a readable image.');

        // 1. Persist the image locally FIRST.
        await cacheLocalImageWithMeta(cacheKey, dataUrl, {
          storagePath: assetPath,
          sourceUrl: '',
          updatedAt: new Date().toISOString()
        });

        // 2. Update the lightweight local student record.
        const currentStudents = DB.get(KEYS.students, []);
        const current = currentStudents.find(x => x.id === st.id);
        if (current) {
          current.photo = dataUrl;
          current.photoUrl = '';
          current.photoStoragePath = assetPath;
        }
        DB.set(KEYS.students, currentStudents);
        renderStudents();

        // 3. Record the action immediately. Audit logging must not depend on
        // Firebase Storage download-URL generation.
        auditAction('update', 'student-photo', st.id, `Updated student photo: ${studentName}`);

        // 4. Back up to Firebase Storage and publish metadata independently.
        try {
          const url = await uploadSchoolAsset(file, 'student-photos', st.classId + '/' + st.id);
          const studentsAfterUpload = DB.get(KEYS.students, []);
          const latest = studentsAfterUpload.find(x => x.id === st.id);
          if (latest) {
            latest.photo = dataUrl;
            latest.photoUrl = url || '';
            latest.photoStoragePath = assetPath;
          }
          DB.set(KEYS.students, studentsAfterUpload);

          if (FIREBASE_ENABLED && currentSchoolId) {
            await saveCloudImageReference('student',st.id,assetPath);
            await upsertImageManifest('student', st.id, {
              classId: st.classId,
              storagePath: assetPath,
              sourceUrl: url || '',
              storageUpdatedAt: new Date().toISOString()
            });
          }

          // Deterministic v21+ paths replace the same object. Remove only a
          // genuinely different legacy object.
          if (oldStoragePath && oldStoragePath !== assetPath) {
            await removeStoragePath(oldStoragePath);
          }

          renderStudents();
        } catch (cloudError) {
          // Local copy is already safe. Do not undo it or overwrite it with a
          // cloud URL. The next image sync/recovery can publish the local copy.
          console.warn('Student photo cloud backup pending:', cloudError);
          alert(`Student photo saved on this browser. Firebase backup is pending.\n\n${cloudError.message || cloudError}`);
        }
      } catch (err) {
        alert('Could not save the student photo locally: ' + (err.message || err));
      } finally {
        input.value = '';
      }
    });
  });
  list.querySelectorAll('.remove-student-photo').forEach(btn => {
    btn.addEventListener('click', () => {
      const students = DB.get(KEYS.students, []);
      const st = students.find(x => x.id === btn.dataset.id);
      const oldPath=st?.photoStoragePath||'',oldUrl=st?.photoUrl||'';
      if (st) { st.photo = ''; st.photoUrl='';st.photoStoragePath='';removeCachedLocalImage(imageCacheKey('student', st.id)); }
      DB.set(KEYS.students, students);
      const cloud = (FIREBASE_ENABLED && currentSchoolId && st)
        ? saveCloudImageReference('student',st.id,'').then(()=>Promise.all([removeImageManifest('student', st.id),oldPath?removeStoragePath(oldPath):removeStorageFile(oldUrl)]))
        : Promise.resolve();
      cloud.then(() => renderStudents()).catch(() => renderStudents());
    });
  });
  list.querySelectorAll('.save-student').forEach(btn => {
    btn.addEventListener('click', async () => {
      const li=btn.closest('li'),name=li.querySelector('.edit-student-name').value.trim(),dob=li.querySelector('.edit-student-dob').value.trim(),gender=li.querySelector('.edit-student-gender').value;
      if(!name||!gender||!dob){const missing=[];if(!name)missing.push('Full name');if(!gender)missing.push('Sex');if(!dob)missing.push('Date of Birth');alert(missing.join(', ')+(missing.length===1?' is required.':' are required.'));return;}
      const admissionId=li.querySelector('.edit-student-id').value.trim(),students=DB.get(KEYS.students,[]),current=students.find(x=>x.id===btn.dataset.id);
      const parentEmailInput=li.querySelector('.edit-student-parent-email'),parentEmail=parentEmailInput?.value.trim()||'';
      if(parentEmail&&!parentEmailInput.checkValidity()){alert('Enter a valid Parent/Guardian Email address, or leave it blank.');parentEmailInput.focus();return;}
      if(!current||!requireClassAccess(current.classId))return;
      const classId=li.querySelector('.edit-student-class').value;
      if(!classId||!getAccessibleClasses().some(c=>c.id===classId)||!requireClassAccess(classId))return;
      if(admissionId&&students.some(x=>x.id!==current.id&&String(x.admissionId||'').trim().toLowerCase()===admissionId.toLowerCase())){alert('Another student already uses this Student ID. Student IDs must be unique.');return;}
      const updated=Object.assign({},current,{name,dob,gender,admissionId,classId,parentPhone:li.querySelector('.edit-student-phone').value.trim(),parentEmail,...disabilityFields(li.querySelector('.edit-student-disability')?.value),guardianName:li.querySelector('.edit-student-guardian')?.value.trim()||'',houseGps:li.querySelector('.edit-student-house-gps')?.value.trim()||''});
      const token=sessionGeneration,userId=currentUid,schoolId=currentSchoolId,oldText=btn.textContent;btn.disabled=true;btn.textContent='Saving…';
      let savedLocally=false;
      try {
        if(FIREBASE_ENABLED&&(!sessionReady||currentStatus!=='active'||cloudHydrationInProgress||!sessionDataReady))throw new Error('School data is still synchronizing. Please wait before saving.');
        if(!isCurrentSession(token,userId,schoolId))return;
        const latest=DB.get(KEYS.students,[]),pos=latest.findIndex(x=>x.id===updated.id);
        if(pos<0)throw new Error('Student details changed while saving. Please reopen the student.');
        if(!requireClassAccess(latest[pos].classId)||!requireClassAccess(updated.classId))return;
        // Persist the edit and its durable outbox together. Cloud confirmation
        // happens through the existing verified queue, never inside this form.
        const next=latest.slice();next[pos]=Object.assign({},latest[pos],updated);
        DB.set(KEYS.students,next);savedLocally=true;
        editingStudentId=null;
        auditAction('update','student',updated.id,`Updated student: ${updated.name}`);
        renderStudents();renderClasses();settleRecordRow('studentList', updated.id, 'saved');
      } catch(error) {
        alert((savedLocally?'Student changes are saved on this device. Reopen the student list to view them.':'Student changes were NOT saved on this device. Keep the form open and retry.')+'\n\n'+(error.message||error));
      } finally {
        if(isCurrentSession(token,userId,schoolId)){btn.disabled=false;btn.textContent=oldText;}
      }
    });
  });
  list.querySelectorAll('.del-student').forEach(btn => {
    btn.addEventListener('click', () => deleteRecordsV40('students', [String(btn.dataset.id)]));
  });
  recordScreenRender('Students', renderStarted, pageStudents.length);
}

document.getElementById('studentClassSelect').addEventListener('change', e => {
  try { localStorage.setItem(studentClassSelectionKey(), e.target.value || ''); } catch (err) {}
  studentListVisibleCount = STUDENT_RESULTS_PAGE_SIZE;
  studentDetailsTableVisibleCount = STUDENT_RESULTS_PAGE_SIZE;
  renderStudents();
});
document.getElementById('studentSearchInput').addEventListener('input', () => {
  studentListVisibleCount = STUDENT_RESULTS_PAGE_SIZE;
  studentDetailsTableVisibleCount = STUDENT_RESULTS_PAGE_SIZE;
  renderStudents();
});
document.getElementById('studentListMoreBtn')?.addEventListener('click', () => {
  studentListVisibleCount += STUDENT_RESULTS_PAGE_SIZE;
  renderStudents();
});

const toggleAddStudentBtn = document.getElementById('toggleAddStudentBtn');
const addStudentForm = document.getElementById('addStudentForm');
if (toggleAddStudentBtn && addStudentForm) {
  toggleAddStudentBtn.addEventListener('click', () => {
    const open = addStudentForm.classList.toggle('hidden') === false;
    toggleAddStudentBtn.textContent = open ? 'Collapse' : 'Expand';
    toggleAddStudentBtn.setAttribute('aria-expanded', String(open));
  });
}

const newStudentDob = document.getElementById('newStudentDob');
const newStudentAge = document.getElementById('newStudentAge');
if (newStudentDob && newStudentAge) {
  const updateNewStudentAge = () => { newStudentAge.value = calculateStudentAge(newStudentDob.value); };
  newStudentDob.addEventListener('input', updateNewStudentAge);
  newStudentDob.addEventListener('change', updateNewStudentAge);
}

const studentCreatePending = new Map();
let newStudentPhotoPreviewUrl = '';
const newStudentPhotoInput = document.getElementById('newStudentPhoto');
const newStudentPhotoPreview = document.getElementById('newStudentPhotoPreview');
function clearNewStudentPhotoPreview() {
  if (newStudentPhotoPreviewUrl) URL.revokeObjectURL(newStudentPhotoPreviewUrl);
  newStudentPhotoPreviewUrl = '';
  if (newStudentPhotoPreview) { newStudentPhotoPreview.replaceChildren(); newStudentPhotoPreview.hidden = true; }
}
if (newStudentPhotoInput && newStudentPhotoPreview) {
  newStudentPhotoInput.addEventListener('change', () => {
    clearNewStudentPhotoPreview();
    const file = newStudentPhotoInput.files && newStudentPhotoInput.files[0];
    if (!file) return;
    const image = document.createElement('img');
    image.className = 'new-student-photo-thumbnail';
    image.alt = 'Selected student profile picture';
    newStudentPhotoPreviewUrl = URL.createObjectURL(file);
    image.src = newStudentPhotoPreviewUrl;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-text';
    remove.textContent = 'Remove selected photo';
    remove.addEventListener('click', () => { newStudentPhotoInput.value = ''; clearNewStudentPhotoPreview(); });
    newStudentPhotoPreview.append(image, remove);
    newStudentPhotoPreview.hidden = false;
  });
}
document.getElementById('addStudentBtn').addEventListener('click', async () => {
  const classId=document.getElementById('newStudentClassSelect').value;if(!classId){alert('Select a destination class.');return;}if(classId==='__all__'){alert('Select one class before adding students.');return;}if(!requireClassAccess(classId))return;
  const nameInput=document.getElementById('newStudentName'),dobInput=document.getElementById('newStudentDob'),validation=document.getElementById('addStudentValidation'),name=nameInput.value.trim(),dob=dobInput.value.trim();
  if(!name||!dob){validation.textContent=!name&&!dob?'Full name and Date of Birth are required before the student can be added.':(!name?'Full name is required before the student can be added.':'Date of Birth is required before the student can be added.');validation.classList.add('show');return;}
  const parentEmailInput=document.getElementById('newStudentParentEmail'),parentEmail=parentEmailInput.value.trim();if(parentEmail&&!parentEmailInput.checkValidity()){validation.textContent='Enter a valid Parent/Guardian Email address, or leave it blank.';validation.classList.add('show');parentEmailInput.focus();return;}
  validation.classList.remove('show');const gender=document.getElementById('newStudentGender').value;if(!gender){validation.textContent='Sex is required before the student can be added.';validation.classList.add('show');return;}
  const admissionId=document.getElementById('newStudentId').value.trim(),students=DB.get(KEYS.students,[]);if(admissionId&&students.some(x=>String(x.admissionId||'').trim().toLowerCase()===admissionId.toLowerCase())){validation.textContent='Another student already uses this Student ID. Student IDs must be unique.';validation.classList.add('show');return;}
  const createKey=JSON.stringify([sessionGeneration,currentUid,currentSchoolId,classId]);
  const createId=studentCreatePending.get(createKey)||uid();studentCreatePending.set(createKey,createId);
  const record={id:createId,classId,name,dob,gender,admissionId,parentPhone:document.getElementById('newStudentPhone').value.trim(),parentEmail,...disabilityFields(document.getElementById('newStudentDisability')?.value),guardianName:document.getElementById('newStudentGuardian')?.value.trim()||'',houseGps:document.getElementById('newStudentHouseGps')?.value.trim()||''};
  const photoFile=newStudentPhotoInput?.files?.[0]||null,btn=document.getElementById('addStudentBtn'),oldText=btn.textContent,token=sessionGeneration,userId=currentUid,schoolId=currentSchoolId;let studentSaved=false;btn.disabled=true;btn.textContent=photoFile?'Preparing photo…':'Saving…';
  try{
    let photoData='';
    if(photoFile){if(photoFile.type&&!photoFile.type.startsWith('image/'))throw new Error('Choose an image file for the student profile picture.');photoData=await fileToDataUrl(photoFile);if(!isDataImage(photoData))throw new Error('The selected profile picture is not a readable image.');if(!isCurrentSession(token,userId,schoolId))return;}
    const localOnly=FIREBASE_ENABLED&&(navigator.onLine===false||offlineAuthenticatedMode);if(FIREBASE_ENABLED&&(!sessionReady||currentStatus!=='active'||cloudHydrationInProgress||!sessionDataReady))throw new Error('School data is still synchronizing.');if(FIREBASE_ENABLED&&currentSchoolId&&!localOnly){if(cloudHydrationInProgress||!sessionDataReady)throw new Error('School data is still synchronizing.');btn.textContent='Saving…';await safetyCall('saveSchoolEntity',{field:'students',key:String(record.id),base:null,value:stripImagesForCloud('students',record),expectedSchoolId:currentSchoolId});if(!isCurrentSession(token,userId,schoolId))return;setLastSyncedNow();}
    let photoStoragePath='';
    if(photoFile){photoStoragePath=schoolAssetPath(photoFile,'student-photos',record.classId+'/'+record.id);await cacheLocalImageWithMeta(imageCacheKey('student',record.id),photoData,{storagePath:photoStoragePath,sourceUrl:'',updatedAt:new Date().toISOString()});if(!isCurrentSession(token,userId,schoolId))return;record.photo=photoData;record.photoUrl='';record.photoStoragePath=photoStoragePath;}
    recoverSyncJournal();const latest=DB.get(KEYS.students,[]),existing=latest.findIndex(x=>x.id===record.id);if(existing<0)latest.push(record);else latest[existing]=record;DB.set(KEYS.students,latest,{skipCloudSync:!localOnly});studentCreatePending.delete(createKey);studentSaved=true;document.getElementById('studentSearchInput').value='';nameInput.value='';dobInput.value='';newStudentAge.value='';document.getElementById('newStudentId').value='';document.getElementById('newStudentPhone').value='';parentEmailInput.value='';document.getElementById('newStudentGender').value='';if(document.getElementById('newStudentDisability'))document.getElementById('newStudentDisability').value='';if(document.getElementById('newStudentGuardian'))document.getElementById('newStudentGuardian').value='';if(document.getElementById('newStudentHouseGps'))document.getElementById('newStudentHouseGps').value='';if(newStudentPhotoInput)newStudentPhotoInput.value='';clearNewStudentPhotoPreview();renderStudents();renderClasses();addStudentForm.classList.remove('hidden');toggleAddStudentBtn.textContent='Collapse';toggleAddStudentBtn.setAttribute('aria-expanded','true');nameInput.focus({preventScroll:true});nameInput.scrollIntoView({block:'nearest',behavior:'smooth'});auditAction('create','student',record.id,`Added student: ${record.name}`);
    if(photoFile&&FIREBASE_ENABLED&&currentSchoolId){try{const url=await uploadSchoolAsset(photoFile,'student-photos',record.classId+'/'+record.id);if(!isCurrentSession(token,userId,schoolId))return;const saved=DB.get(KEYS.students,[]),current=saved.find(x=>x.id===record.id);if(current){current.photo=photoData;current.photoUrl=url||'';current.photoStoragePath=photoStoragePath;}DB.set(KEYS.students,saved,{skipCloudSync:!localOnly});await saveCloudImageReference('student',record.id,photoStoragePath);if(!isCurrentSession(token,userId,schoolId))return;await upsertImageManifest('student',record.id,{classId:record.classId,storagePath:photoStoragePath,sourceUrl:url||'',storageUpdatedAt:new Date().toISOString()});if(!isCurrentSession(token,userId,schoolId))return;setLastSyncedNow();renderStudents();}catch(photoError){if(isCurrentSession(token,userId,schoolId)){console.warn('New student photo cloud backup pending:',photoError);alert(`Student added. The photo is saved on this browser; Firebase backup is pending.\n\n${photoError.message||photoError}`);}}}
  }catch(error){if(isCurrentSession(token,userId,schoolId))alert('Student was NOT added to SchoolHub.\n\n'+(error.message||error));}finally{if(isCurrentSession(token,userId,schoolId)){btn.disabled=false;btn.textContent=studentSaved?'Add next student':oldText;}}
});

// Keep record IDs across retries, including a lost acknowledgement from the cloud.
const bulkAddPending = new Map();
function prepareBulkAdd(kind, text, classId, previous) {
  const idField = kind === 'staff' ? 'staffId' : 'admissionId';
  const usedIds = new Map(DB.get(KEYS[kind], []).map(record => [String(record[idField] || '').trim().toLowerCase(), record.id]).filter(([id]) => id));
  const errors = [], items = [], invalidLines = [], inputIds = new Set();
  const rejectLine = (raw, index, message) => { errors.push(`Line ${index + 1}: ${message}`); invalidLines.push(raw.trim()); };
  const reusable = previous ? previous.items.slice() : [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const [rawName, ...parts] = line.split(',');
    const name = rawName.trim();
    const shorthand = parts.length === 1 ? /^(female|male|f|m)\s+(.+)$/i.exec(parts[0].trim()) : null;
    let gender = '', externalId;
    {
      if (parts.length < 1 || parts.length > (kind === 'staff' ? 2 : 3) || (kind === 'staff' && parts.length !== 2 && !shorthand)) { rejectLine(raw, index, `Use ${kind === 'staff' ? 'Full name, Sex, Staff ID' : 'Full name, Sex, optional Student ID, optional Parent/Guardian Email'}.`); return; }
      const sex = (shorthand ? shorthand[1] : parts[0]).trim().toLowerCase();
      gender = sex === 'female' || sex === 'f' ? 'F' : sex === 'male' || sex === 'm' ? 'M' : '';
      if (!gender) { rejectLine(raw, index, 'Sex is required. Use Female/Male or F/M.'); return; }
      externalId = (shorthand ? shorthand[2] : (parts[1] || '')).trim();
    }
    const parentEmail=kind==='staff'?'':String(parts[2]||'').trim();
    if(parentEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail)){rejectLine(raw,index,'Parent/Guardian Email must be a valid email address, or blank.');return;}
    const key = externalId.toLowerCase();
    if (!name || (kind === 'staff' && !externalId)) { rejectLine(raw, index, `${kind === 'staff' ? 'Name and Staff ID are required.' : 'Name is required.'}`); return; }
    const oldIndex = reusable.findIndex(item => item.line === line);
    const old = oldIndex < 0 ? null : reusable.splice(oldIndex, 1)[0];
    if (key && (inputIds.has(key) || (usedIds.has(key) && usedIds.get(key) !== old?.record.id))) { rejectLine(raw, index, `${kind === 'staff' ? 'Staff' : 'Student'} ID ${externalId} is already in use.`); return; }
    if (key) inputIds.add(key);
    const record = old?.record || (kind === 'staff'
      ? {id:uid(), name, sex:gender, staffId:externalId, role:'Teacher'}
      : {id:uid(), classId, name, gender, admissionId:externalId, parentPhone:'', parentEmail});
    if(kind==='student'&&parentEmail)record.parentEmail=parentEmail;
    items.push({line, record});
  });
  return {items, errors, invalidLines};
}

async function bulkAddPeople(kind) {
  const staff = kind === 'staff';
  const classId = staff ? '' : document.getElementById('bulkStudentClassSelect').value;
  if (staff) { if (!requireHeadTeacher('manage staff')) return; }
  else { if (!classId) { alert('Select a destination class.'); return; } if (classId === '__all__') { alert('Select one class before adding students.'); return; } if (!requireClassAccess(classId)) return; }
  const textarea = document.getElementById(staff ? 'bulkStaffInput' : 'bulkStudentInput');
  const button = document.getElementById(staff ? 'bulkAddStaffBtn' : 'bulkAddStudentsBtn');
  if (button.disabled) return;
  const token = sessionGeneration, userId = currentUid, schoolId = currentSchoolId;
  const pendingKey = JSON.stringify([kind, token, userId, schoolId, classId]);
  const plan = prepareBulkAdd(kind, textarea.value, classId, bulkAddPending.get(pendingKey));
  const feedback = document.getElementById(staff ? 'bulkStaffValidation' : 'bulkStudentValidation');
  if (feedback) { feedback.textContent = ''; feedback.classList.remove('show'); }
  if (plan.errors.length) {
    const message = 'Some rows need correction. Valid rows will still be added; rows with errors remain in this box.\n' + plan.errors.join('\n');
    if (feedback) { feedback.textContent = message; feedback.classList.add('show'); }
    if (!plan.items.length) { alert(message); return; }
  }
  if (!plan.items.length) return;
  bulkAddPending.set(pendingKey, plan);
  const total = plan.items.length, oldText = button.textContent;
  let saved = 0;
  button.disabled = true; textarea.disabled = true;
  try {
    if (FIREBASE_ENABLED && (navigator.onLine === false || offlineAuthenticatedMode)) {
      if (!sessionReady || currentStatus !== 'active' || cloudHydrationInProgress || !sessionDataReady) throw Error('School data is still synchronizing.');
      recoverSyncJournal();
      const latest = DB.get(KEYS[kind], []), ids = new Set(latest.map(record => record.id));
      DB.set(KEYS[kind], latest.concat(plan.items.filter(({record}) => !ids.has(record.id)).map(item => item.record)));
      saved = plan.items.length; plan.items.splice(0); textarea.value = plan.invalidLines.join('\n');
      const searchField = document.getElementById(staff ? 'staffSearch' : 'studentSearchInput'); if (searchField) searchField.value = '';
      bulkAddPending.delete(pendingKey);
      auditAction('import', kind, '', `Bulk added ${saved} ${kind} locally.`);
      let message = 'Saved ' + saved + (staff ? ' staff member(s)' : ' pupils') + ' on this device. Pending upload after account verification.';
      if (plan.invalidLines.length) message += ' ' + plan.invalidLines.length + ' row(s) still need correction below.';
      alert(message); return;
    }
    while (plan.items.length) {
      if (!isCurrentSession(token, userId, schoolId)) return;
      // Each create checks a deletion marker. Stay within the rules' 20-read
      // batch budget, with room for user/permission checks.
      const chunk = plan.items.slice(0, 10);
      button.textContent = `Saving ${saved} of ${total}…`;
      if (FIREBASE_ENABLED && schoolId) {
        if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
        await saveEntityImport(kind,chunk.map(({record})=>record),[]);
        if (!isCurrentSession(token, userId, schoolId)) return;
        setLastSyncedNow();
      }
      const latest = DB.get(KEYS[kind], []), ids = new Set(latest.map(record => record.id));
      DB.set(KEYS[kind], latest.concat(chunk.filter(({record}) => !ids.has(record.id)).map(item => item.record)), {skipCloudSync:true});
      saved += chunk.length;
      plan.items.splice(0, chunk.length);
      textarea.value = plan.items.map(item => item.line).concat(plan.invalidLines).join('\n');
    }
    bulkAddPending.delete(pendingKey);
    const searchField = document.getElementById(staff ? 'staffSearch' : 'studentSearchInput'); if (searchField) searchField.value = '';
    auditAction('import', kind, '', `Bulk added ${saved} ${kind} records.`);
    textarea.value=plan.invalidLines.join('\n');
    alert(`Added ${saved} ${staff ? 'staff member(s)' : 'student(s)'} and saved to SchoolHub.${plan.errors.length?'\n\nThese lines were not added. Fix them and try again; they remain in the box:\n'+plan.errors.join('\n'):''}`);
  } catch (error) {
    if (isCurrentSession(token, userId, schoolId)) {
      const message = `Confirmed ${saved} of ${total} ${kind} saved locally. A server interruption may have saved additional rows. Keep the remaining entries below, reconnect, and review before retrying.\n\n` + (error.message || error);
      if (feedback) { feedback.textContent = message; feedback.classList.add('show'); }
      alert(message);
    }
  } finally {
    button.disabled = false; textarea.disabled = false; button.textContent = oldText;
    if (isCurrentSession(token, userId, schoolId)) {
      if (staff) renderStaff(); else { renderStudents(); renderClasses(); }
    } else { bulkAddPending.delete(pendingKey); textarea.value = ''; }
  }
}
document.getElementById('bulkAddStudentsBtn').addEventListener('click', () => bulkAddPeople('students'));
document.getElementById('bulkAddStaffBtn').addEventListener('click', () => bulkAddPeople('staff'));

async function showStudentDetails(studentId) {
  const st = DB.get(KEYS.students, []).find(x => x.id === studentId);
  if (!st || (isTeacher() && !canAccessClass(st.classId))) return;
  const classes = DB.get(KEYS.classes, []);
  const cls = classes.find(c => c.id === st.classId);
  const content = document.getElementById('studentDetailsContent');
  if (!content) return;
  const settings = DB.get(KEYS.settings, {});
  const periodReady = !!(settings.currentTerm && settings.currentYear && st.classId);
  const canReviewReport = periodReady && canPrintClassReports(st.classId);
  const gradeRecordId = periodReady ? gradeKey(st.classId, settings.currentTerm, settings.currentYear) : '';
  const pendingStudent = dirtyIdsFor(KEYS.students).includes(st.id);
  const pendingGrades = gradeRecordId && dirtyIdsFor(KEYS.grades).includes(gradeRecordId);
  const pendingRemarks = gradeRecordId && dirtyIdsFor(KEYS.remarks).includes(gradeRecordId);
  const pendingWork = pendingStudent || pendingGrades || pendingRemarks;
  const syncProblem = (pendingStudent && syncErrors.has(KEYS.students)) || (pendingGrades && syncErrors.has(KEYS.grades)) || (pendingRemarks && syncErrors.has(KEYS.remarks));
  const result = canReviewReport ? computeClassResults(st.classId, settings.currentTerm, settings.currentYear).find(row => row.student.id === st.id) : null;
  const selectedSubjects = canReviewReport ? reportSubjectsForClass(st.classId, settings.currentTerm, settings.currentYear) : [];
  const completeIds = new Set(result?.entries.map(entry => entry.subject.id) || []);
  const missingNames = selectedSubjects.filter(subject => !completeIds.has(subject.id)).map(subject => subject.name);
  const scoreStatus = !periodReady ? 'Set the current term, year and class before preparing a report.'
    : !canReviewReport ? 'Your assigned class and subjects can be opened in Grades. The Head Teacher or class/form teacher prepares complete reports.'
    : result?.subjectCount ? `${result.entries.length} of ${result.subjectCount} subject results complete${missingNames.length ? '. Still needed: ' + missingNames.join(', ') : '. Ready to review in Reports.'}`
    : 'Select subjects for this class before preparing a report.';
  const syncStatus = syncProblem ? 'A learner or class-result change needs attention in Sync Center. Saved changes remain on this device.'
    : pendingWork ? 'A learner or class-result change is saved on this device; waiting for cloud confirmation.'
    : 'No local learner or class-result changes waiting to sync.';
  const contactStatus = st.parentEmail ? `Email: ${st.parentEmail}.` : 'Email missing: Add a Parent/Guardian Email for direct report email and invitations.';
  const phoneStatus = st.parentPhone ? `Phone: ${st.parentPhone}.` : 'Phone missing: add a Parent/Guardian phone for WhatsApp sharing.';

  const rows = [
    ['Full name', st.name || '—'],
    ['Student ID', st.admissionId || '—'],
    ['Sex', st.gender === 'M' ? 'Male' : (st.gender === 'F' ? 'Female' : '—')],
    ['Date of Birth', st.dob || '—'],
    ['Age', calculateStudentAge(st.dob) || '—'],
    ['Class', cls ? cls.name : '—'],
    ['Disability', disabilityLabel(studentDisability(st)) || '—'],
    ['Parent/Guardian', st.guardianName || '—'],
    ['Parent/Guardian phone', st.parentPhone || '—'],
    ['Parent/Guardian Email', st.parentEmail || '—'],
    ['House No. / GhanaPost GPS', st.houseGps || '—']
  ];

  // Student photos are stored in IndexedDB rather than the structured student
  // record. Resolve the local cache first, then recover the image from Storage
  // when it is not yet cached on this browser.
  let photo = isDataImage(st.photo) ? st.photo : '';
  if (!photo) {
    try {
      photo = await getOrSyncReportImage(
        'student',
        st.id,
        st.photoStoragePath || '',
        st.photoUrl || '',
        st.classId && currentSchoolId
          ? `schools/${currentSchoolId}/student-photos/${st.classId}/${st.id}`
          : ''
      );
    } catch (e) {
      console.warn('Could not load student photo for details:', e);
    }
  }

  content.innerHTML = (photo
      ? `<div class="student-detail-photo-wrap"><img src="${escapeHtml(photo)}" alt="Student photo" class="student-detail-photo"></div>`
      : '') +
    rows.map(([label, value]) => `<div class="staff-detail-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('') +
    `<section class="learner-journey" aria-label="Learner progress"><h3>Learner journey</h3><p><strong>Report readiness:</strong> ${escapeHtml(scoreStatus)}</p><p><strong>Sync:</strong> ${escapeHtml(syncStatus)}</p>${isHeadTeacher() ? `<p><strong>Contact:</strong> ${escapeHtml(contactStatus)} ${escapeHtml(phoneStatus)}</p><div data-learner-cloud-status role="status" aria-live="polite">Checking parent link and communication history…</div>` : ''}<div class="student-detail-links"><button type="button" class="btn-secondary" data-student-grades>Open Grades</button>${canReviewReport ? '<button type="button" class="btn-secondary" data-student-report>Open Reports</button>' : ''}${isHeadTeacher() ? '<button type="button" class="btn-secondary" data-student-communication>Message parent</button><button type="button" class="btn-secondary" data-student-portal>Parent Portal</button>' : ''}${pendingWork ? '<button type="button" class="btn-secondary" data-student-sync>Open Sync Center</button>' : ''}</div></section>`;
  if (isHeadTeacher()) {
    const cloudStatus = content.querySelector('[data-learner-cloud-status]');
    if (cloudStatus && currentSchoolId && typeof firebase !== 'undefined') {
      const responseSchoolId = currentSchoolId;
      firebase.functions().httpsCallable('getLearnerJourneyStatus')({ expectedSchoolId: currentSchoolId, studentId: st.id })
        .then(response => {
          if (!cloudStatus.isConnected || currentSchoolId !== responseSchoolId) return;
          const data = response.data || {};
          const linked = data.linkedParents || [];
          const invites = data.invitations || [];
          const published = data.publishedReports || [];
          const emails = data.emailHistory || [];
          const currentReport = published.find(item => item.term === settings.currentTerm && item.year === settings.currentYear);
          const parentText = linked.length ? `Linked: ${linked.map(item => item.email).join(', ')}`
            : invites.length ? `Invitation awaiting parent sign-in: ${invites.map(item => item.email).join(', ')}` : 'No parent account linked or active invitation.';
          const history = emails.length ? emails.slice(0, 5).map(item => {
            const date = item.at ? new Date(item.at).toLocaleDateString() : 'Date unavailable';
            const state = item.state === 'accepted' ? 'Email accepted by mail server' : item.state === 'needs-review' ? 'Email needs review' : 'Email send started';
            return `<li>${escapeHtml(date)} · ${escapeHtml(state)} · ${escapeHtml(item.recipient)}</li>`;
          }).join('') : '<li>No direct report email attempts recorded.</li>';
          cloudStatus.innerHTML = `<p><strong>Parent Portal:</strong> ${escapeHtml(parentText)}</p><p><strong>Current report PDF:</strong> ${currentReport ? 'Published; linked parents can open it' : 'Not published for this term'}</p><strong>Communication history:</strong><ul>${history}</ul><p class="hint">Email history shows SchoolHub direct report emails only. Email and WhatsApp drafts opened in another app cannot be confirmed here.</p>`;
        })
        .catch(() => { if (cloudStatus.isConnected) cloudStatus.textContent = 'Could not load parent links and communication history. Reconnect and reopen this learner.'; });
    }
  }
  const openLearnerRow = (view, selector, render) => {
    closeStudentDetails();
    showView(view);
    const select = document.getElementById(view === 'grades' ? 'gradesClassSelect' : 'reportsClassSelect');
    if (select) { select.value = st.classId; if (view === 'reports') reportListFocusId = String(st.id); render(); }
    const rowButton = [...document.querySelectorAll(selector)].find(button => button.dataset.student === st.id || button.dataset.id === st.id);
    rowButton?.closest('tr, li')?.scrollIntoView({ block: 'center' });
  };
  content.querySelector('[data-student-grades]')?.addEventListener('click', () => openLearnerRow('grades', '#gradesTableWrap input[data-student]', renderGradesTable));
  content.querySelector('[data-student-report]')?.addEventListener('click', () => openLearnerRow('reports', '#reportsStudentList button[data-id]', renderReportsStudentList));
  content.querySelector('[data-student-sync]')?.addEventListener('click', () => { closeStudentDetails(); document.getElementById('profileSyncCenterBtn')?.click(); });
  content.querySelector('[data-student-communication]')?.addEventListener('click', () => {
    closeStudentDetails();
    openLearnerCommunication(st.id, 'report-card');
  });
  content.querySelector('[data-student-portal]')?.addEventListener('click', () => {
    closeStudentDetails();
    openLearnerParentPortal(st.id);
  });

  document.getElementById('studentDetailsDialog').classList.remove('hidden');
}

function closeStudentDetails() {
  const dialog = document.getElementById('studentDetailsDialog');
  if (dialog) dialog.classList.add('hidden');
}

const studentDetailsCloseBtn = document.getElementById('studentDetailsCloseBtn');
if (studentDetailsCloseBtn) studentDetailsCloseBtn.addEventListener('click', closeStudentDetails);
const studentDetailsDialog = document.getElementById('studentDetailsDialog');
if (studentDetailsDialog) studentDetailsDialog.addEventListener('click', e => { if (e.target === studentDetailsDialog) closeStudentDetails(); });

/* ---------- Subjects ---------- */
let editingSubjectId = null;
let subjectArrangeMode = false;
let draggedSubjectId = null;
let subjectDragMoved = false;
let subjectDragPointerId = null;

function saveSubjectOrderFromList(list) {
  const ids = Array.from(list.querySelectorAll('.subject-sort-item')).map(li => li.dataset.subjectId);
  const subjects = DB.get(KEYS.subjects, []);
  const byId = new Map(subjects.map(sub => [sub.id, sub]));
  const reordered = [];
  ids.forEach((id, index) => {
    const sub = byId.get(id);
    if (sub) {
      sub.order = index;
      reordered.push(sub);
    }
  });
  subjects.forEach(sub => {
    if (!reordered.includes(sub)) {
      sub.order = reordered.length;
      reordered.push(sub);
    }
  });
  DB.set(KEYS.subjects, reordered);
}

function moveSubjectRow(list, dragged, clientY) {
  const rows = Array.from(list.querySelectorAll('.subject-sort-item:not(.dragging)'));
  let closest = null;
  let closestOffset = Number.NEGATIVE_INFINITY;
  rows.forEach(row => {
    const rect = row.getBoundingClientRect();
    const offset = clientY - rect.top - rect.height / 2;
    if (offset < 0 && offset > closestOffset) {
      closestOffset = offset;
      closest = row;
    }
  });
  if (closest) list.insertBefore(dragged, closest);
  else list.appendChild(dragged);
}

function finishSubjectDrag(list) {
  if (!draggedSubjectId) return;
  const wasMoved = subjectDragMoved;
  const dragged = list.querySelector(`[data-subject-id="${CSS.escape(draggedSubjectId)}"]`);
  if (dragged) dragged.classList.remove('dragging');
  if (wasMoved) {
    saveSubjectOrderFromList(list);
    renderSubjects();
  }
  draggedSubjectId = null;
  subjectDragMoved = false;
  subjectDragPointerId = null;
}

function moveSubjectByStep(subjectId, direction) {
  if (!subjectArrangeMode) return;
  const subjects = sortSubjectsByOrder(DB.get(KEYS.subjects, []));
  const index = subjects.findIndex(sub => sub.id === subjectId);
  if (index < 0) return;
  const target = index + direction;
  if (target < 0 || target >= subjects.length) return;
  const temp = subjects[index];
  subjects[index] = subjects[target];
  subjects[target] = temp;
  subjects.forEach((sub, i) => { sub.order = i; });
  DB.set(KEYS.subjects, subjects);
  auditAction('update', 'subject-order', subjectId, 'Reordered subjects');
  renderSubjects();
}

// Delegated pointer handling makes touch dragging reliable on Android/iOS as
// well as mouse dragging on desktop. The document-level listeners avoid losing
// pointermove/pointerup when the finger or mouse leaves the small drag handle.
if (!window.__schoolhubSubjectDragHandlers) {
  window.__schoolhubSubjectDragHandlers = true;
  document.addEventListener('pointermove', event => {
    if (!draggedSubjectId) return;
    if (subjectDragPointerId !== null && event.pointerId !== subjectDragPointerId) return;
    const list = document.getElementById('subjectList');
    const row = list && list.querySelector(`[data-subject-id="${CSS.escape(draggedSubjectId)}"]`);
    if (!list || !row) return;
    moveSubjectRow(list, row, event.clientY);
    subjectDragMoved = true;
    event.preventDefault();
  }, { passive: false });
  document.addEventListener('pointerup', event => {
    if (!draggedSubjectId) return;
    if (subjectDragPointerId !== null && event.pointerId !== subjectDragPointerId) return;
    finishSubjectDrag(document.getElementById('subjectList'));
  });
  document.addEventListener('pointercancel', event => {
    if (!draggedSubjectId) return;
    if (subjectDragPointerId !== null && event.pointerId !== subjectDragPointerId) return;
    finishSubjectDrag(document.getElementById('subjectList'));
  });
}

function renderSubjects() {
  if (FIREBASE_ENABLED && !sessionDataReady) { const el = document.getElementById('subjectList'); if (el) el.innerHTML = '<li class="empty">Loading your school workspace…</li>'; return; }
  const list = document.getElementById('subjectList');
  const subjects = DB.get(KEYS.subjects, []);
  ensureSubjectOrder(subjects);
  const orderedSubjects = sortSubjectsByOrder(subjects);
  list.innerHTML = '';

  const arrangeBtn = document.getElementById('toggleSubjectArrangeBtn');
  const orderHint = document.getElementById('subjectOrderHint');
  if (arrangeBtn) arrangeBtn.textContent = subjectArrangeMode ? 'Done Arranging' : 'Arrange Order';
  if (orderHint) {
    orderHint.textContent = subjectArrangeMode
      ? 'Drag to set Primary/JHS subject order. Each class chooses its subjects in Classes, including Nursery/KG.'
      : 'Primary/JHS aggregate uses the first 4 selected subjects plus the 2 best remaining grades. Nursery/KG uses all subjects selected for that class.';
  }

  if (!orderedSubjects.length) {
    list.innerHTML = '<li class="empty">No subjects yet — add one below.</li>';
    return;
  }

  orderedSubjects.forEach((sub, index) => {
    const li = document.createElement('li');
    li.className = 'subject-sort-item' + (subjectArrangeMode ? ' arranging' : '');
    li.dataset.subjectId = sub.id;
    if (editingSubjectId === sub.id && !subjectArrangeMode) {
      li.innerHTML = `<div class="edit-row">
        <input type="text" class="edit-subject-name" value="${escapeHtml(sub.name)}">
        <div class="edit-actions">
          <button class="save-btn save-subject" data-id="${sub.id}">Update</button>
          <button class="cancel-btn cancel-subject" data-dismiss-ui>Cancel</button>
        </div>
      </div>`;
    } else if (subjectArrangeMode) {
      const role = index < 4 ? 'Core ' + (index + 1) : 'Best-subject pool';
      li.innerHTML = `<div class="subject-order-main">
          <span class="subject-drag-handle" role="button" tabindex="0" aria-label="Drag ${escapeHtml(sub.name)} to reorder" title="Drag to reorder">☷</span>
          <div class="subject-order-text"><strong>${escapeHtml(sub.name)}</strong><div class="subject-order-role">${escapeHtml(role)}</div></div>
        </div>
        <div class="subject-order-actions">
          <button type="button" class="subject-move-up" data-id="${sub.id}" aria-label="Move ${escapeHtml(sub.name)} up" title="Move up">▲</button>
          <button type="button" class="subject-move-down" data-id="${sub.id}" aria-label="Move ${escapeHtml(sub.name)} down" title="Move down">▼</button>
        </div>`;
    } else {
      li.innerHTML = `<div class="subject-row-main"><strong>${escapeHtml(sub.name)}</strong></div>
        <div class="actions">
          ${rowActionIcon('edit', 'edit-subject', 'data-id', sub.id, 'subject')}
          ${rowActionIcon('delete', 'del-subject', 'data-id', sub.id, 'subject')}
        </div>`;
    }
    list.appendChild(li);
  });

  list.querySelectorAll('.edit-subject').forEach(btn => {
    btn.addEventListener('click', () => { editingSubjectId = btn.dataset.id; renderSubjects(); });
  });
  list.querySelectorAll('.cancel-subject').forEach(btn => {
    btn.addEventListener('click', () => { editingSubjectId = null; renderSubjects(); });
  });
  list.querySelectorAll('.save-subject').forEach(btn => {
    btn.addEventListener('click', () => {
      const li = btn.closest('li');
      const name = li.querySelector('.edit-subject-name').value.trim();
      if (!name) return;
      const subjects = DB.get(KEYS.subjects, []);
      const sub = subjects.find(x => x.id === btn.dataset.id);
      if (subjects.some(x => x.id !== btn.dataset.id && subjectNameKey(x.name) === subjectNameKey(name))) {
        alert('A subject with that name already exists. Use its existing entry so scores stay together.');
        return;
      }
      if (sub) sub.name = name;
      DB.set(KEYS.subjects, subjects);
      auditAction('update', 'subject', sub ? sub.id : btn.dataset.id, `Updated subject: ${sub ? sub.name : ''}`);
      editingSubjectId = null;
      renderSubjects();
    });
  });
  list.querySelectorAll('.del-subject').forEach(btn => {
    btn.addEventListener('click', () => deleteRecordsV40('subjects', [String(btn.dataset.id)]));
  });

  if (subjectArrangeMode) {
    list.querySelectorAll('.subject-move-up').forEach(btn => {
      btn.addEventListener('click', () => moveSubjectByStep(btn.dataset.id, -1));
    });
    list.querySelectorAll('.subject-move-down').forEach(btn => {
      btn.addEventListener('click', () => moveSubjectByStep(btn.dataset.id, 1));
    });
    list.querySelectorAll('.subject-drag-handle').forEach(handle => {
      handle.addEventListener('pointerdown', event => {
        if (event.button !== undefined && event.button !== 0) return;
        const row = handle.closest('.subject-sort-item');
        if (!row) return;
        draggedSubjectId = row.dataset.subjectId;
        subjectDragPointerId = event.pointerId;
        subjectDragMoved = false;
        row.classList.add('dragging');
        try { handle.setPointerCapture(event.pointerId); } catch (e) {}
        event.preventDefault();
      });
    });
  }
}

document.getElementById('toggleSubjectArrangeBtn').addEventListener('click', () => {
  if (!requireHeadTeacher('arrange subjects')) return;
  editingSubjectId = null;
  subjectArrangeMode = !subjectArrangeMode;
  renderSubjects();
});

document.getElementById('addSubjectBtn').addEventListener('click', () => {
  if (!requireHeadTeacher('manage subjects')) return;
  const input = document.getElementById('newSubjectName');
  const name = input.value.trim();
  if (!name) return;
  const subjects = DB.get(KEYS.subjects, []);
  if (subjects.some(sub => subjectNameKey(sub.name) === subjectNameKey(name))) {
    alert('That subject already exists. Use the existing entry so scores stay together.');
    return;
  }
  subjects.forEach(sub => { sub.order = subjectOrderValue(sub, 0); });
  const maxOrder = subjects.reduce((max, sub) => Math.max(max, Number(sub.order) || 0), -1);
  subjects.push({ id: uid(), name, order: maxOrder + 1 });
  DB.set(KEYS.subjects, subjects);
  input.value = '';
  renderSubjects();
});


/* ---------- v40 Students tab upgrade ---------- */
const STUDENT_TRANSFER_FIELDS = [
  {key:'name', label:'Full Name'},
  {key:'admissionId', label:'Student ID'},
  {key:'gender', label:'Sex'},
  {key:'dob', label:'Date of Birth'},
  {key:'disability', label:'Disability'},
  {key:'guardianName', label:'Parent/Guardian'},
  {key:'parentPhone', label:'Parent/Guardian Phone'},
  {key:'parentEmail', label:'Parent/Guardian Email'},
  {key:'houseGps', label:'House No. / GhanaPost GPS'},
  {key:'className', label:'Class'}
];
const DISABILITY_CATEGORIES = ['None','Visual','Hearing','Speech','Physical','Intellectual','Autism','Chronic Health (e.g. Epilepsy)','Multiple Disabilities','Other'];
const DISABILITY_LEGACY_YES = 'Yes (category not reviewed)';
// Stored 'Yes' and 'No' come from the old dropdown. They are displayed differently but never rewritten.
function disabilityLabel(value) {
  return value === 'Yes' ? DISABILITY_LEGACY_YES : value === 'No' ? 'None' : String(value || '');
}
// The category lives in its own field, which older app versions carry along untouched.
// The old field keeps Yes/No; if an older app changes it, that newer answer wins.
function studentDisability(st) {
  const category = st?.disabilityCategory;
  return category && st.disability === (category === 'None' ? 'No' : 'Yes') ? category : String(st?.disability || '');
}
function disabilityFields(selected) {
  const category = DISABILITY_CATEGORIES.includes(selected) ? selected : '';
  return {disability: category ? (category === 'None' ? 'No' : 'Yes') : String(selected || ''), disabilityCategory: category};
}
function disabilityOptions(current) {
  const value = String(current || '');
  const options = DISABILITY_CATEGORIES.map(name => [name === 'None' && value === 'No' ? 'No' : name, name]);
  if (value && !options.some(option => option[0] === value)) options.unshift([value, disabilityLabel(value)]);
  return '<option value="">Select</option>' + options.map(([key, label]) => `<option value="${escapeHtml(key)}" ${key === value ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
}
function importedDisability(raw, current) {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return {value: ''};
  let value = DISABILITY_CATEGORIES.find(name => name.toLowerCase() === text) || '';
  if (text === 'yes' || text === 'y' || text === DISABILITY_LEGACY_YES.toLowerCase()) value = 'Yes';
  if (text === 'no' || text === 'n') value = 'No';
  if (!value) return {issue: 'Disability must be one of: ' + DISABILITY_CATEGORIES.join(', ') + '.'};
  const reviewed = current && !['Yes','No','None'].includes(current) && DISABILITY_CATEGORIES.includes(current);
  if (reviewed && value === 'Yes') return {value: ''};
  if (reviewed && value === 'No') return {issue: 'This student already has a disability category. Change it in the student record.'};
  if (current === 'No' && value === 'None') return {value: 'No'};
  return {value};
}
const STUDENT_DETAILS_COLUMNS = [
  {key:'name', label:'Full Name'}, {key:'admissionId', label:'Student ID'},
  {key:'gender', label:'Sex'}, {key:'dob', label:'DOB'}, {key:'age', label:'Age'},
  {key:'disability', label:'Disability'}, {key:'guardianName', label:'Parent/Guardian'},
  {key:'parentPhone', label:'Phone'}, {key:'parentEmail', label:'Parent/Guardian Email'},
  {key:'houseGps', label:'House No. / GhanaPost GPS'}, {key:'className', label:'Class'}
];
let pendingStudentImport = null;

function installStudentOnboardingControls() {
  for (const [buttonId, panelId, title] of [['toggleBulkStudentsBtn','bulkStudentForm','Bulk add'],['toggleStudentExcelBtn','studentExcelForm','Excel template']]) {
    const button = document.getElementById(buttonId), panel = document.getElementById(panelId);
    if (!button || !panel || button.dataset.studentOnboardingBound) continue;
    button.dataset.studentOnboardingBound = 'true';
    button.addEventListener('click', () => {
      const open = panel.classList.toggle('hidden') === false;
      button.textContent = open ? 'Collapse' : 'Expand';
      button.setAttribute('aria-expanded', String(open));
      button.setAttribute('aria-label', (open ? 'Collapse ' : 'Expand ') + title);
    });
  }
  for (const [id, event, handler] of [['studentTemplateBtn','click',()=>exportStudentsWorkbook(true)],['importStudentsBtn','click',()=>document.getElementById('studentImportInput').click()],['studentImportInput','change',handleStudentImportFile]]) {
    const control = document.getElementById(id);
    if (control && !control.dataset.studentOnboardingBound) { control.dataset.studentOnboardingBound='true'; control.addEventListener(event,handler); }
  }
}

function installStudentRecoveryControls() {
  const button = document.getElementById('checkStudentRecoveryBtn');
  if (button && !button.dataset.studentRecoveryBound) {
    button.addEventListener('click', checkStudentRecovery);
    button.dataset.studentRecoveryBound = '1';
  }
}

function installStudentTabUpgrade() {
  installStudentRecoveryControls();
  installStudentOnboardingControls();
  const form = document.getElementById('addStudentForm');
  const addBtn = document.getElementById('addStudentBtn');
  if (form && addBtn && !document.getElementById('newStudentDisability')) {
    const host = document.createElement('div');
    host.className = 'student-extra-fields';
    host.innerHTML = `
      <label>Disability
        <select id="newStudentDisability">${disabilityOptions('')}</select>
      </label>
      <label>Parent/Guardian <input type="text" id="newStudentGuardian" placeholder="Parent/Guardian"></label>
      <label>Parent/Guardian Email (optional) <input type="email" id="newStudentParentEmail" maxlength="254" autocomplete="email" placeholder="parent@example.com"></label>
      <label>House No. / GhanaPost GPS <input type="text" id="newStudentHouseGps" placeholder="e.g. House 12 / NT-123-4567"></label>`;
    addBtn.parentNode.insertBefore(host, addBtn);
  }

  const search = document.getElementById('studentSearchInput');
  if (search && !document.getElementById('studentSearchCount')) {
    const count = document.createElement('p');
    count.id = 'studentSearchCount';
    count.className = 'hint student-search-count';
    count.setAttribute('aria-live', 'polite');
    search.closest('.student-results-filters').after(count);
  }
}

function studentClassName(student) {
  const c = DB.get(KEYS.classes, []).find(x => x.id === student.classId);
  return c ? c.name : '';
}
function studentClassIdByName(name) {
  const wanted = String(name || '').trim().toLowerCase();
  const c = getAccessibleClasses().find(x => String(x.name || '').trim().toLowerCase() === wanted);
  return c ? c.id : '';
}
function studentTransferValue(st, key) {
  if (key === 'className') return studentClassName(st);
  if (key === 'gender') return st.gender === 'M' ? 'Male' : (st.gender === 'F' ? 'Female' : st.gender || '');
  return st[key] || '';
}
function studentDetailsValue(st, key) {
  if (key === 'disability') return disabilityLabel(studentDisability(st));
  if (key === 'age') return String(calculateStudentAge(st.dob) || '—');
  if (key === 'className') return studentClassName(st) || '—';
  if (key === 'gender') return st.gender === 'M' ? 'Male' : st.gender === 'F' ? 'Female' : (st.gender || '—');
  return String(st[key] ?? '').trim() || '—';
}

function normalizeRecoveryClassName(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function currentClassIdForRecoveredStudent(record, backupClasses) {
  const classes = getAccessibleClasses();
  const direct = classes.find(c => String(c.id) === String(record.classId || ''));
  if (direct) return direct.id;
  const oldClass = (backupClasses || []).find(c => String(c.id) === String(record.classId || ''));
  if (!oldClass) return '';
  const wanted = normalizeRecoveryClassName(oldClass.name);
  const match = classes.find(c => normalizeRecoveryClassName(c.name) === wanted);
  return match ? match.id : '';
}

function studentRecoverySnapshots(schoolId) {
  const out = [];
  try {
    const prefix = recoveryKey(schoolId);
    let history = [];
    try { history = JSON.parse(localStorage.getItem(prefix + '__history_index') || '[]'); } catch (e) {}
    const keys = [prefix, prefix + '__staff_repair_original'].concat(Array.isArray(history) ? history : []);
    Array.from(new Set(keys)).forEach(key => {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const backup = JSON.parse(raw);
      if (String(backup.schoolId || '') !== String(schoolId || '')) return;
      const students = Array.isArray(backup.data?.students) ? backup.data.students : [];
      const classes = Array.isArray(backup.data?.classes) ? backup.data.classes : [];
      if (students.length) out.push({ key, students, classes, createdAt: backup.createdAt || '' });
    });
  } catch (e) { console.warn('Could not read student recovery snapshots:', e); }
  return out;
}

function collectMissingStudentCandidates(schoolId) {
  const existing = DB.get(KEYS.students, []);
  const byId = new Set(existing.map(s => String(s.id || '')).filter(Boolean));
  const byAdmission = new Set(existing.map(s => String(s.admissionId || '').trim().toLowerCase()).filter(Boolean));
  const seen = new Set();
  const missing = [];
  const unresolved = [];
  studentRecoverySnapshots(schoolId).forEach(snapshot => {
    snapshot.students.forEach(source => {
      if (!source || !source.id || !source.name) return;
      const id = String(source.id);
      const admission = String(source.admissionId || '').trim().toLowerCase();
      if (byId.has(id) || (admission && byAdmission.has(admission))) return;
      const dedupe = admission ? `a:${admission}` : `i:${id}`;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      const classId = currentClassIdForRecoveredStudent(source, snapshot.classes);
      const oldClass = snapshot.classes.find(c => String(c.id) === String(source.classId || ''));
      const record = Object.assign({}, source, classId ? { classId } : {});
      const item = { record, className: oldClass?.name || studentClassName(record) || 'Unknown class', sourceDate: snapshot.createdAt || '' };
      if (classId) missing.push(item); else unresolved.push(item);
    });
  });
  return { missing, unresolved };
}

async function restoreRecoveredStudents(items, token, userId, schoolId) {
  if (!items.length || !isCurrentSession(token, userId, schoolId)) return;
  const existing = DB.get(KEYS.students, []);
  const byId = new Set(existing.map(s => String(s.id || '')).filter(Boolean));
  const byAdmission = new Set(existing.map(s => String(s.admissionId || '').trim().toLowerCase()).filter(Boolean));
  const additions = items.map(x => x.record).filter(record => {
    const id = String(record.id || '');
    const admission = String(record.admissionId || '').trim().toLowerCase();
    if (!id || !record.name || !record.classId || byId.has(id) || (admission && byAdmission.has(admission))) return false;
    byId.add(id); if (admission) byAdmission.add(admission);
    return true;
  });
  if (!additions.length) return;
  let restored=additions;
  if (FIREBASE_ENABLED && currentSchoolId) {
    if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
    restored=[];
    for(const chunk of cloudChunk(additions,25)){
      const result=await safetyCall('restoreSchoolEntities',{field:'students',records:stripImagesForCloud('students',chunk),expectedSchoolId:currentSchoolId});
      restored.push(...(result.saved||[]));
    }
    if (!isCurrentSession(token, userId, schoolId)) return;
    forgetDeletionVersions('students',restored.map(record=>String(record.id)));
    setLastSyncedNow();
  }
  const originals=new Map(additions.map(record=>[String(record.id),record]));
  DB.set(KEYS.students, existing.concat(restored.map(record=>({...record,photo:originals.get(String(record.id))?.photo||''}))), { skipCloudSync:true });
  auditAction('recover', 'students', '', `Restored ${restored.length} missing student record(s) from a saved SchoolHub copy.`);
  renderStudents(); renderClasses();
}

async function checkStudentRecovery() {
  if (!isHeadTeacher() && !isActiveGuest()) { alert('Only the Head Teacher can restore missing school-wide student records.'); return; }
  const host = document.getElementById('studentRecoveryPreview');
  if (!host) return;
  const token = sessionGeneration, userId = currentUid, schoolId = currentSchoolId;
  host.classList.remove('hidden');
  host.textContent = 'Checking saved student copies…';
  try {
    const found = collectMissingStudentCandidates(schoolId);
    if (!isCurrentSession(token, userId, schoolId)) return;
    host.innerHTML = `<h3>Student recovery check</h3><p>${found.missing.length ? `Found ${found.missing.length} student record(s) in saved copies that are missing from the current Students list. Select only the records you want restored.` : 'No additional student records were found in this browser’s saved recovery copies.'}</p>`;
    if (found.unresolved.length) {
      const note = document.createElement('p');
      note.className = 'hint';
      note.textContent = `${found.unresolved.length} older record(s) could not be matched safely to a current class and were not offered for restoration.`;
      host.appendChild(note);
    }
    found.missing.forEach((item, index) => {
      const label = document.createElement('label');
      label.className = 'student-recovery-item';
      label.innerHTML = `<input type="checkbox" data-student-recovery-index="${index}"> <strong>${escapeHtml(item.record.name)}</strong> · ${escapeHtml(item.record.admissionId || 'No ID')} · ${escapeHtml(item.className)}`;
      host.appendChild(label);
    });
    if (!found.missing.length) return;
    const restore = document.createElement('button');
    restore.type = 'button'; restore.className = 'btn-primary'; restore.textContent = 'Restore selected students';
    host.appendChild(restore);
    restore.addEventListener('click', async () => {
      if (!isCurrentSession(token, userId, schoolId)) return;
      const selected = Array.from(host.querySelectorAll('input[data-student-recovery-index]:checked')).map(el => found.missing[Number(el.dataset.studentRecoveryIndex)]).filter(Boolean);
      if (!selected.length) { alert('Select at least one student to restore.'); return; }
      restore.disabled = true; restore.textContent = 'Restoring…';
      try {
        await restoreRecoveredStudents(selected, token, userId, schoolId);
        host.innerHTML = `<h3>Student recovery complete</h3><p>Restored ${selected.length} selected student record(s) to their classes and saved them to SchoolHub.</p>`;
      } catch (e) {
        restore.disabled = false; restore.textContent = 'Restore selected students';
        alert('Student recovery was NOT saved. Existing student data was left unchanged.\n\n' + (e.message || e));
      }
    });
  } catch (e) {
    host.textContent = 'Could not check student recovery copies: ' + (e.message || e);
  }
}

function exportStudentsWorkbook(templateOnly) {
  if (typeof XLSX === 'undefined') {
    if (exportStudentsWorkbook.loading) return;
    exportStudentsWorkbook.loading = true;
    const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
    window.SchoolHubLibraries.loadXlsx().then(() => {
      if(isCurrentSession(token,uid,school))exportStudentsWorkbook(templateOnly);
    }).catch(error => alert('Could not open spreadsheet tools: ' + error.message))
      .finally(() => { exportStudentsWorkbook.loading = false; });
    return;
  }
  const columns = templateOnly ? STUDENT_TRANSFER_FIELDS : STUDENT_DETAILS_COLUMNS;
  const rows = [columns.map(f => f.label)];
  if (!templateOnly) {
    const students = currentStudentTableRows();
    if (!students.length) { alert('No students match the selected class and search.'); return; }
    students.forEach(st => rows.push(columns.map(f => studentDetailsValue(st, f.key))));
  }
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  Object.keys(sheet).filter(k => k[0] !== '!').forEach(k => { sheet[k].t = 's'; sheet[k].z = '@'; delete sheet[k].f; });
  sheet['!cols'] = columns.map(f => ({wch: Math.max(16, f.label.length + 4)}));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Students');
  if (templateOnly) {
    const help = XLSX.utils.aoa_to_sheet([
    ['Student import instructions'],
    ['Full Name, Student ID, Sex, Date of Birth and Class are required.'],
    ['Student ID is the matching key. Existing IDs update; new IDs add students.'],
    ['Class must exactly match an existing SchoolHub class name.'],
    ['Sex accepts Male/Female or M/F. Disability accepts None, Visual, Hearing, Speech, Physical, Intellectual, Autism, Chronic Health (e.g. Epilepsy), Multiple Disabilities or Other.'],
    ['Blank optional cells preserve existing details when updating.'],
    ['No student is deleted by an import. Preview changes before saving.']
  ]);
    help['!cols'] = [{wch:105}];
    XLSX.utils.book_append_sheet(book, help, 'Instructions');
  }
  XLSX.writeFile(book, templateOnly ? 'SchoolHub_students_template.xlsx' : 'SchoolHub_students_' + new Date().toISOString().slice(0,10) + '.xlsx');
}

function readStudentWorkbook(book) {
  const sheet = book.Sheets[book.SheetNames.includes('Students') ? 'Students' : book.SheetNames[0]];
  if (!sheet || !sheet['!ref']) throw new Error('The Students sheet is empty.');
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (range.e.r - range.s.r > 5000 || range.e.c - range.s.c > 100) throw new Error('Import at most 5,000 students and 100 columns at a time.');
  const matrix = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = sheet[XLSX.utils.encode_cell({r,c})];
      if (cell?.f) throw new Error('The Students sheet contains formulas. Paste their values before importing.');
      if (cell?.t === 'e') throw new Error('The Students sheet contains an Excel error. Correct it before importing.');
      if (cell?.t === 'd') {
        const date = cell.v instanceof Date ? cell.v : new Date(cell.v);
        if (!Number.isFinite(date.getTime())) throw new Error('The Students sheet contains an invalid date.');
        row.push(`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`);
      } else row.push(cell == null ? '' : String(cell.w ?? cell.v ?? '').trim());
    }
    matrix.push(row);
  }
  const headers=(matrix.shift()||[]).map(x=>String(x).trim().toLowerCase()), index={}, headerErrors=[];
  STUDENT_TRANSFER_FIELDS.forEach(f => {
    const matches=headers.map((h,i)=>h===f.label.toLowerCase()||h===f.key.toLowerCase()?i:-1).filter(i=>i>=0);
    if(matches.length>1) headerErrors.push(`Duplicate column: ${f.label}.`);
    index[f.key]=matches.length?matches[0]:-1;
  });
  ['name','admissionId','gender','dob','className'].forEach(key=>{if(index[key]<0) headerErrors.push(STUDENT_TRANSFER_FIELDS.find(f=>f.key===key).label + ' column is required.');});
  const duplicateHeaderErrors = headerErrors.filter(message => message.startsWith('Duplicate column:'));
  if(duplicateHeaderErrors.length) throw new Error(duplicateHeaderErrors.join(' '));
  return matrix.map((r,rowIndex)=>({r,row:rowIndex+2})).filter(item=>item.r.some(v=>String(v).trim())).map(({r,row})=>{
    const values={}; STUDENT_TRANSFER_FIELDS.forEach(f=>values[f.key]=index[f.key]>=0?String(r[index[f.key]]??'').trim():'');
    return {row,values,headerErrors:headerErrors.filter(message=>!message.startsWith('Duplicate column:'))};
  });
}

function planStudentImport(rows, destinationClassId) {
  const accessibleClasses = getAccessibleClasses();
  const destinationError = destinationClassId !== undefined && !accessibleClasses.some(c => c.id === destinationClassId)
    ? 'Select an accessible destination class.'
    : '';
  const existing = DB.get(KEYS.students, []);
  const admissionGroups = new Map();
  existing.forEach(st => {
    const key = String(st.admissionId || '').trim().toLowerCase();
    if (!key) return;
    if (!admissionGroups.has(key)) admissionGroups.set(key, []);
    admissionGroups.get(key).push(st);
  });
  const byAdmission = new Map(Array.from(admissionGroups.entries()).filter(([,items]) => items.length === 1).map(([key,items]) => [key,items[0]]));
  const importedIdRows = new Map();
  rows.forEach(item => {
    const key = String(item.values?.admissionId || '').trim().toLowerCase();
    if (!key) return;
    if (!importedIdRows.has(key)) importedIdRows.set(key, []);
    importedIdRows.get(key).push(item.row);
  });
  const plannedRows = rows.map(item => {
    const v = item.values || {};
    const sid = String(v.admissionId || '').trim();
    const key = sid.toLowerCase();
    const issues = [];
    if (destinationError) issues.push(destinationError);
    if (item.headerErrors?.length) issues.push(...item.headerErrors);
    if (!String(v.name || '').trim()) issues.push('Full Name is required.');
    if (!sid) issues.push('Student ID is required.');
    if (!String(v.gender || '').trim()) issues.push('Sex is required.');
    if (!String(v.dob || '').trim()) issues.push('Date of Birth is required.');
    if (!String(v.className || '').trim()) issues.push('Class is required.');
    const duplicateRows = importedIdRows.get(key) || [];
    if (key && duplicateRows.length > 1) issues.push('Student ID ' + sid + ' is repeated in rows ' + duplicateRows.join(', ') + '. Keep one row or give each student a unique ID.');
    const g = String(v.gender || '').trim().toLowerCase();
    const gender = g === 'male' || g === 'm' ? 'M' : (g === 'female' || g === 'f' ? 'F' : '');
    if (g && !gender) issues.push('Sex must be Male/Female or M/F.');
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v.dob || ''));
    const parsedDob = dateMatch ? new Date(String(v.dob) + 'T00:00:00Z') : null;
    if (v.dob && (!parsedDob || !Number.isFinite(parsedDob.getTime()) || parsedDob.toISOString().slice(0,10) !== v.dob)) issues.push('Date of Birth must be a valid YYYY-MM-DD date.');
    if (Object.values(v).some(value => String(value || '').length > 500)) issues.push('One or more fields are too long.');
    const parentEmail=String(v.parentEmail||'').trim();
    if(parentEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parentEmail))issues.push('Parent/Guardian Email must be a valid email address, or blank.');
    if(parentEmail.length>254)issues.push('Parent/Guardian Email must not exceed 254 characters.');
    const classIdFromFile = studentClassIdByName(String(v.className || '').trim());
    const classId = destinationClassId === undefined ? classIdFromFile : destinationClassId;
    if (v.className && !classIdFromFile) issues.push('Class "' + v.className + '" does not exist in SchoolHub.');
    if (destinationClassId !== undefined && v.className && classIdFromFile !== destinationClassId) issues.push('Spreadsheet Class must match the selected destination class.');
    const duplicates = admissionGroups.get(key) || [];
    if (duplicates.length > 1) issues.push('Student ID ' + sid + ' matches multiple existing students. Correct those records first.');
    const current = byAdmission.get(key);
    if (current && !canAccessClass(current.classId)) issues.push('You cannot update this student’s current class.');
    const imported = importedDisability(v.disability, studentDisability(current));
    if (imported.issue) issues.push(imported.issue);
    const disability = imported.value;
    const rowIssues = Array.from(new Set(issues));
    if (rowIssues.length) return {row:item.row, values:v, source:item, status:'needs-correction', issues:rowIssues, change:null};
    const merged = current ? Object.assign({}, current) : {id:uid()};
    merged.name = String(v.name).trim(); merged.admissionId = sid; merged.gender = gender; merged.dob = v.dob; merged.classId = classId;
    ['guardianName','parentPhone','parentEmail','houseGps'].forEach(k => { if (v[k]) merged[k] = v[k]; });
    if (disability) Object.assign(merged, disabilityFields(disability));
    return {row:item.row, values:v, source:item, status:'ready', issues:[], change:{mode:current ? 'Update' : 'Add', record:merged}};
  });
  return {
    rows:plannedRows,
    changes:plannedRows.filter(item => item.change).map(item => item.change),
    errors:plannedRows.filter(item => item.issues.length).map(item => 'Row ' + item.row + ': ' + item.issues.join(' '))
  };
}

function showStudentImportPreviewLegacy(rows) {
  const host = document.getElementById('studentImportPreview');
  const destinationClassId = document.getElementById('studentImportClassSelect').value;
  pendingStudentImport = null;
  const plan = planStudentImport(rows, destinationClassId);
  if (plan.errors.length) {
    host.classList.remove('hidden');
    host.innerHTML = '<h3>Student import needs attention</h3><ul>' + plan.errors.slice(0,30).map(e => '<li>' + escapeHtml(e) + '</li>').join('') + '</ul>';
    return;
  }
  pendingStudentImport = {rows, destinationClassId, snapshot:JSON.stringify(DB.get(KEYS.students, [])), token:sessionGeneration, uid:currentUid, schoolId:currentSchoolId};
  const added = plan.changes.filter(x => x.mode === 'Add').length;
  host.classList.remove('hidden');
  host.innerHTML = `<h3>Students import preview</h3><p>${added} to add · ${plan.changes.length-added} to update · ${plan.changes.length} total</p>
    <div class="table-scroll"><table class="grades-table"><thead><tr><th>Action</th><th>Student ID</th><th>Name</th><th>Class</th></tr></thead><tbody>` +
    plan.changes.map(x => `<tr><td>${x.mode}</td><td>${escapeHtml(x.record.admissionId)}</td><td>${escapeHtml(x.record.name)}</td><td>${escapeHtml(studentClassName(x.record))}</td></tr>`).join('') +
    `</tbody></table></div><div class="staff-data-actions"><button type="button" id="applyStudentImport" class="btn-primary">Save imported students</button><button type="button" id="cancelStudentImport" data-dismiss-ui>Cancel</button></div>`;
  document.getElementById('cancelStudentImport').onclick = clearStudentImport;
  document.getElementById('applyStudentImport').onclick = saveStudentImport;
  host.scrollIntoView({block:'start',behavior:'smooth'});
}

function clearStudentImportLegacy() {
  pendingStudentImport = null;
  const host = document.getElementById('studentImportPreview');
  if (host) { host.innerHTML=''; host.classList.add('hidden'); }
}

async function saveStudentImportLegacy() {
  const p = pendingStudentImport;
  if (!p || !isCurrentSession(p.token,p.uid,p.schoolId)) { clearStudentImport(); return; }
  const latest = DB.get(KEYS.students, []);
  if (JSON.stringify(latest) !== p.snapshot) { alert('Student details changed while this preview was open. Review the import again.'); showStudentImportPreview(p.rows); return; }
  if (document.getElementById('studentImportClassSelect').value !== p.destinationClassId) { alert('Destination class changed. Review the import again.'); showStudentImportPreview(p.rows); return; }
  const plan = planStudentImport(p.rows, p.destinationClassId);
  if (plan.errors.length) { showStudentImportPreview(p.rows); return; }
  const map = new Map(latest.map(st => [String(st.id), st]));
  plan.changes.forEach(x => map.set(String(x.record.id), x.record));
  const merged = Array.from(map.values());
  const btn = document.getElementById('applyStudentImport');
  if (btn) { btn.disabled=true; btn.textContent='Saving to SchoolHub…'; }
  try {
    if (FIREBASE_ENABLED && currentSchoolId) {
      if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
      await saveEntityImport('students',plan.changes.map(x=>x.record),latest);
      if (!isCurrentSession(p.token,p.uid,p.schoolId)) return;
      setLastSyncedNow();
    }
    DB.set(KEYS.students, merged, {skipCloudSync:true});
    auditAction('import','students','',`Imported ${plan.changes.length} student records.`);
    clearStudentImport(); editingStudentId=null; renderStudents(); renderClasses();
    alert(`Students import saved to SchoolHub. ${plan.changes.filter(x=>x.mode==='Add').length} added; ${plan.changes.filter(x=>x.mode==='Update').length} updated.`);
  } catch (e) {
    if (btn) { btn.disabled=false; btn.textContent='Save imported students'; }
    alert('Student import stopped. Your local student list is unchanged; earlier rows may have reached the cloud. Reconnect and review before retrying.\n\n' + (e.message || e));
  }
}

function renderStudentImportPreviewPanel() {
  const host = document.getElementById('studentImportPreview');
  const pending = pendingStudentImport;
  if (!host || !pending) return;
  const rows = pending.plan.rows || [];
  const readyRows = rows.filter(item => item.status === 'ready');
  const correctionRows = rows.filter(item => item.status !== 'ready');
  const addCount = readyRows.filter(item => item.change.mode === 'Add').length;
  const updateCount = readyRows.length - addCount;
  const shownRows = rows.slice(0, pending.visibleCount);
  let markup = '<h3>Review student import</h3>' +
    '<p class="student-import-summary"><strong>' + readyRows.length + ' ready</strong> (' + addCount + ' to add · ' + updateCount + ' to update) · <strong>' + correctionRows.length + ' need correction</strong></p>';
  if (pending.notice) markup += '<p class="student-import-notice" role="status">' + escapeHtml(pending.notice) + '</p>';
  markup += '<p class="hint">Ready rows can be imported now. Rows needing correction are held back and will not block the ready rows.</p>' +
    '<div class="student-import-review-table-scroll" role="region" aria-label="Student import row review" tabindex="0"><table class="student-import-review-table"><thead><tr><th scope="col">Row</th><th scope="col">Status</th><th scope="col">Student ID</th><th scope="col">Name</th><th scope="col">Class</th><th scope="col">What to fix</th></tr></thead><tbody>';
  markup += shownRows.map(item => {
    const value = item.values || {};
    const ready = item.status === 'ready';
    const mode = ready ? ' · ' + item.change.mode : '';
    const issues = item.issues.length ? item.issues.map(escapeHtml).join(' ') : '—';
    return '<tr><td>' + item.row + '</td><td><span class="student-import-row-status ' + (ready ? 'is-ready' : 'needs-correction') + '">' +
      (ready ? 'Ready' + mode : 'Needs correction') + '</span></td><td>' + escapeHtml(value.admissionId || '—') + '</td><td>' +
      escapeHtml(value.name || '—') + '</td><td>' + escapeHtml(value.className || '—') + '</td><td class="student-import-issues">' + issues + '</td></tr>';
  }).join('');
  markup += '</tbody></table></div>';
  if (rows.length > shownRows.length) {
    markup += '<p class="hint student-import-page-status">Showing ' + shownRows.length + ' of ' + rows.length + ' rows.</p><button type="button" id="showMoreStudentImportRows">Show next ' +
      Math.min(100, rows.length - shownRows.length) + ' rows</button>';
  }
  markup += '<div class="student-import-review-actions">';
  markup += '<button type="button" id="applyStudentImport" class="btn-primary"' + (readyRows.length ? '' : ' disabled') + '>' +
    (readyRows.length ? 'Import ' + readyRows.length + ' ready row(s)' : 'No ready rows to import') + '</button>';
  if (correctionRows.length) markup += '<button type="button" id="chooseCorrectedStudentImport">Choose corrected file</button>';
  markup += '<button type="button" id="cancelStudentImport">Clear preview</button></div>';
  host.classList.remove('hidden');
  host.innerHTML = markup;
  const apply = document.getElementById('applyStudentImport');
  if (apply && readyRows.length) apply.addEventListener('click', saveStudentImport);
  document.getElementById('cancelStudentImport')?.addEventListener('click', clearStudentImport);
  document.getElementById('chooseCorrectedStudentImport')?.addEventListener('click', () => document.getElementById('studentImportInput')?.click());
  document.getElementById('showMoreStudentImportRows')?.addEventListener('click', () => {
    if (!pendingStudentImport) return;
    pendingStudentImport.visibleCount += 100;
    renderStudentImportPreviewPanel();
  });
}

function showStudentImportPreview(rows) {
  const destinationClassId = document.getElementById('studentImportClassSelect').value;
  const plan = planStudentImport(rows, destinationClassId);
  pendingStudentImport = {
    rows,
    destinationClassId,
    snapshot:JSON.stringify(DB.get(KEYS.students, [])),
    token:sessionGeneration,
    uid:currentUid,
    schoolId:currentSchoolId,
    plan,
    visibleCount:100,
    notice:''
  };
  renderStudentImportPreviewPanel();
  document.getElementById('studentImportPreview')?.scrollIntoView({block:'start',behavior:'smooth'});
}

function clearStudentImport() {
  pendingStudentImport = null;
  const host = document.getElementById('studentImportPreview');
  if (host) { host.innerHTML=''; host.classList.add('hidden'); }
}

async function saveStudentImport() {
  const pending = pendingStudentImport;
  if (!pending || !isCurrentSession(pending.token,pending.uid,pending.schoolId)) { clearStudentImport(); return; }
  const latest = DB.get(KEYS.students, []);
  if (JSON.stringify(latest) !== pending.snapshot) {
    alert('Student details changed while this preview was open. Review the import again.');
    showStudentImportPreview(pending.rows);
    return;
  }
  if (document.getElementById('studentImportClassSelect').value !== pending.destinationClassId) {
    alert('Destination class changed. Review the import again.');
    showStudentImportPreview(pending.rows);
    return;
  }
  const readyRows = pending.plan.rows.filter(item => item.status === 'ready');
  const changes = readyRows.map(item => item.change);
  if (!changes.length) return;
  const invalidRows = pending.plan.rows.filter(item => item.status !== 'ready');
  const map = new Map(latest.map(st => [String(st.id), st]));
  changes.forEach(change => map.set(String(change.record.id), change.record));
  const merged = Array.from(map.values());
  const button = document.getElementById('applyStudentImport');
  if (button) { button.disabled=true; button.textContent='Saving ready rows…'; }
  try {
    if (FIREBASE_ENABLED && currentSchoolId) {
      if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
      await saveEntityImport('students',changes.map(change=>change.record),latest);
      if (!isCurrentSession(pending.token,pending.uid,pending.schoolId)) return;
      setLastSyncedNow();
    }
    DB.set(KEYS.students, merged, {skipCloudSync:true});
    auditAction('import','students','', 'Imported ' + changes.length + ' student record(s).');
    editingStudentId=null; renderStudents(); renderClasses();
    const added = changes.filter(change => change.mode === 'Add').length;
    const updated = changes.length - added;
    if (invalidRows.length) {
      pendingStudentImport.rows = invalidRows.map(item => item.source).filter(Boolean);
      pendingStudentImport.plan = {
        rows:invalidRows,
        changes:[],
        errors:invalidRows.map(item => 'Row ' + item.row + ': ' + item.issues.join(' '))
      };
      pendingStudentImport.snapshot = JSON.stringify(merged);
      pendingStudentImport.notice = added + ' added and ' + updated + ' updated. The remaining ' + invalidRows.length + ' row(s) were not saved. Correct them in the spreadsheet, then choose the corrected file to review again.';
      pendingStudentImport.visibleCount = 100;
      renderStudentImportPreviewPanel();
    } else {
      clearStudentImport();
      alert('Students import saved to SchoolHub. ' + added + ' added; ' + updated + ' updated.');
    }
  } catch (error) {
    if (button) { button.disabled=false; button.textContent='Import ' + changes.length + ' ready row(s)'; }
    alert('Student import stopped. Your local student list is unchanged; earlier rows may have reached the cloud. Reconnect and review before retrying.\n\n' + (error.message || error));
  }
}

async function handleStudentImportFile(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  if (file.size > 5*1024*1024) { alert('Import file is too large. Maximum size is 5 MB.'); return; }
  const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
  try { if(typeof XLSX==='undefined')await window.SchoolHubLibraries.loadXlsx(); }
  catch(error){ alert('Could not open spreadsheet tools: ' + error.message); return; }
  if(!isCurrentSession(token,uid,school))return;
  const reader = new FileReader();
  reader.onload = () => {
    if(!isCurrentSession(token,uid,school))return;
    try {
      const book = XLSX.read(reader.result, {type:'array', cellDates:true});
      showStudentImportPreview(readStudentWorkbook(book));
    } catch (err) { alert('Could not read the student spreadsheet: ' + (err.message || err)); }
  };
  reader.readAsArrayBuffer(file);
}

function currentStudentTableRows() {
  const query = String(document.getElementById('studentSearchInput')?.value || '').trim().toLowerCase();
  const selectedClass = document.getElementById('studentClassSelect')?.value || '';
  if (isTeacher() && selectedClass === '__all__') return [];
  return getAccessibleStudents().filter(st => {
    if (!selectedClass || (selectedClass !== '__all__' && st.classId !== selectedClass)) return false;
    if (!query) return true;
    return [st.name,st.admissionId,st.guardianName,st.parentPhone,st.parentEmail,st.houseGps,disabilityLabel(studentDisability(st)),studentClassName(st)].join(' ').toLowerCase().includes(query);
  });
}
function studentDetailsTableHtml(rows) {
  const headings = STUDENT_DETAILS_COLUMNS.map(column => `<th>${escapeHtml(column.label)}</th>`).join('');
  const body = rows.map(st => `<tr>${STUDENT_DETAILS_COLUMNS.map(column => `<td>${escapeHtml(studentDetailsValue(st, column.key))}</td>`).join('')}<td class="student-table-actions">${rowActionIcon('view', 'table-view-student', 'data-id', st.id, 'student')}${rowActionIcon('edit', 'table-edit-student', 'data-id', st.id, 'student')}</td></tr>`).join('');
  return `<table class="grades-table student-details-table"><thead><tr>${headings}<th>Actions</th></tr></thead><tbody>${body || '<tr><td colspan="12" class="empty">No students to display.</td></tr>'}</tbody></table>`;
}

function renderStudentDetailsTableLegacy() {
  installStudentTabUpgrade();
  const list = document.getElementById('studentList');
  if (!list || !list.parentNode) return;
  let panel = document.getElementById('studentDetailsTablePanel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'studentDetailsTablePanel';
    panel.className = 'student-details-table-panel';
    const pagination = document.getElementById('studentListPagination');
    list.parentNode.insertBefore(panel, pagination ? pagination.nextSibling : list.nextSibling);
  }
  const rows = currentStudentTableRows();
  panel.innerHTML = `<div class="staff-data-toolbar"><strong>Student details table</strong><button type="button" id="toggleStudentTableBtn" aria-controls="studentDetailsTableWrap" aria-expanded="${studentTableVisible}">${studentTableVisible?'Hide table':'Show table'}</button></div>
    <div id="studentDetailsTableWrap" ${studentTableVisible?'':'hidden'}>
      <p class="hint">Scroll sideways to see all student details.</p>
      <div class="table-scroll" tabindex="0">${studentDetailsTableHtml(rows)}</div></div>`;
  document.getElementById('toggleStudentTableBtn').onclick = () => { studentTableVisible=!studentTableVisible; renderStudentDetailsTable(); };
  panel.querySelectorAll('.table-view-student').forEach(b => b.onclick=()=>showStudentDetails(b.dataset.id));
  panel.querySelectorAll('.table-edit-student').forEach(b => b.onclick=()=>{editingStudentId=b.dataset.id; renderStudents(); settleRecordRow('studentList', editingStudentId, 'edit');});
}

function renderStudentDetailsTable() {
  installStudentTabUpgrade();
  const list = document.getElementById('studentList');
  if (!list || !list.parentNode) return;
  let panel = document.getElementById('studentDetailsTablePanel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'studentDetailsTablePanel';
    panel.className = 'student-details-table-panel';
    const pagination = document.getElementById('studentListPagination');
    list.parentNode.insertBefore(panel, pagination ? pagination.nextSibling : list.nextSibling);
  }
  const rows = currentStudentTableRows();
  const pageRows = rows.slice(0, studentDetailsTableVisibleCount);
  const toolbar = '<div class="staff-data-toolbar"><strong>Student details table</strong><button type="button" id="toggleStudentTableBtn" aria-controls="studentDetailsTableWrap" aria-expanded="' +
    studentTableVisible + '">' + (studentTableVisible?'Hide table':'Show table') + '</button></div>';
  const table = studentTableVisible
    ? '<div id="studentDetailsTableWrap"><p class="hint">Scroll sideways to see all student details.</p><div class="table-scroll" tabindex="0">' + studentDetailsTableHtml(pageRows) + '</div>' +
      (rows.length > pageRows.length ? '<p class="hint student-details-pagination-status" role="status">Showing ' + pageRows.length + ' of ' + rows.length + ' matching students in this table.</p><button type="button" id="studentDetailsTableMoreBtn">Show ' +
        Math.min(STUDENT_RESULTS_PAGE_SIZE, rows.length - pageRows.length) + ' more students</button>' : '') +
      '<div class="student-table-export"><p class="hint">Excel and Print include all matching students in the selected class and search, including rows not yet shown above.</p><div class="student-table-export-actions"><button type="button" id="exportStudentsBtn">Export to Excel</button><button type="button" id="printStudentsBtn">Print / Save as PDF</button></div></div></div>'
    : '';
  panel.innerHTML = toolbar + table;
  document.getElementById('toggleStudentTableBtn').onclick = () => { studentTableVisible=!studentTableVisible; renderStudentDetailsTable(); };
  document.getElementById('studentDetailsTableMoreBtn')?.addEventListener('click', () => {
    studentDetailsTableVisibleCount += STUDENT_RESULTS_PAGE_SIZE;
    renderStudentDetailsTable();
  });
  panel.querySelector('#exportStudentsBtn')?.addEventListener('click', () => exportStudentsWorkbook(false));
  panel.querySelector('#printStudentsBtn')?.addEventListener('click', printStudentsDetailsTable);
  panel.querySelectorAll('.table-view-student').forEach(b => b.onclick=()=>showStudentDetails(b.dataset.id));
  panel.querySelectorAll('.table-edit-student').forEach(b => b.onclick=()=>{editingStudentId=b.dataset.id; renderStudents(); settleRecordRow('studentList', editingStudentId, 'edit');});
}

function printTableDocument(title, bodyHtml, css, onError = 'Unable to open printing.') {
  window.SchoolHubPrintAttendanceHost?.activeCleanup?.();
  if (typeof printTableDocument.activeCleanup === 'function') printTableDocument.activeCleanup();
  const host = document.createElement('div');
  host.id = 'schoolhubTablePrintHost';
  host.innerHTML = bodyHtml;
  const style = document.createElement('style');
  style.media = 'print';
  style.textContent = css;
  const previousTitle = document.title;
  let finished = false;
  let fallback;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(fallback);
    window.removeEventListener('afterprint', cleanup);
    document.body.classList.remove('schoolhub-table-print-mode');
    document.title = previousTitle;
    host.remove();
    style.remove();
    if (printTableDocument.activeCleanup === cleanup) printTableDocument.activeCleanup = null;
  };
  printTableDocument.activeCleanup = cleanup;
  document.head.appendChild(style);
  document.body.appendChild(host);
  document.body.classList.add('schoolhub-table-print-mode');
  document.title = title;
  fallback = setTimeout(cleanup, 600000);
  // Samsung Internet can dispatch afterprint when its preview opens, before
  // the PDF/print renderer captures this document. Keep the hidden print host
  // until the fallback timer or the next print request in that browser.
  if (!/SamsungBrowser/i.test(typeof navigator === 'undefined' ? '' : navigator.userAgent || ''))
    window.addEventListener('afterprint', cleanup, { once: true });
  try { window.print(); }
  catch (error) { cleanup(); alert(onError); }
}

function printDetailsTable(title, columns, records, valueFn, scopeText = '') {
  if (!records.length) { alert('No records to print.'); return; }
  const school = DB.get(KEYS.settings,{}).schoolName || 'School';
  const table = '<table><thead><tr>' + columns.map(c=>'<th>'+escapeHtml(c.label)+'</th>').join('') + '</tr></thead><tbody>' +
    records.map(r=>'<tr>'+columns.map(c=>'<td>'+escapeHtml(String(valueFn(r,c.key)||'—'))+'</td>').join('')+'</tr>').join('') + '</tbody></table>';
  const css='@page{size:A4 landscape;margin:8mm}html,body{margin:0;padding:0}body{font:8pt Arial,sans-serif;color:#111}h1{font-size:14pt;margin:0 0 2mm}h2{font-size:11pt;margin:0 0 2mm}p{margin:0 0 3mm}table{width:100%;table-layout:fixed;border-collapse:collapse}th,td{border:1px solid #999;padding:2mm 1.5mm;text-align:left;vertical-align:middle;overflow-wrap:anywhere}th{background:#eee}thead{display:table-header-group}tfoot{display:table-footer-group}tr{break-inside:avoid;page-break-inside:avoid}';
  printTableDocument(title,'<h1>'+escapeHtml(school)+'</h1><h2>'+escapeHtml(title)+'</h2><p>'+records.length+' record(s) · '+escapeHtml(new Date().toLocaleDateString())+(scopeText?' · '+escapeHtml(scopeText):'')+'</p>'+table,css);
}

function printStudentsDetailsTable() {
  const selectedClass = document.getElementById('studentClassSelect')?.value || '';
  if (!selectedClass) { alert('Select a class before printing.'); return; }
  const classes = getAccessibleClasses();
  if (selectedClass !== '__all__' && !classes.some(item => item.id === selectedClass)) { alert('This class is not available to your account.'); return; }
  const className = selectedClass === '__all__' ? 'All accessible classes' : classes.find(item => item.id === selectedClass)?.name || 'Selected class';
  const students = currentStudentTableRows();
  if (!students.length) { alert('No records to print.'); return; }
  const query = String(document.getElementById('studentSearchInput')?.value || '').trim();
  const school = DB.get(KEYS.settings, {}).schoolName || 'School';
  const widths = {name:16,admissionId:8,gender:4,dob:8,age:4,disability:9,guardianName:12,parentPhone:9,parentEmail:14,houseGps:9,className:7};
  const totalWidth = STUDENT_DETAILS_COLUMNS.reduce((sum, column) => sum + (widths[column.key] || 8), 0);
  const columns = STUDENT_DETAILS_COLUMNS.map(column => `<col style="width:${((widths[column.key] || 8) / totalWidth * 100).toFixed(2)}%">`).join('');
  const headings = STUDENT_DETAILS_COLUMNS.map(column => `<th scope="col">${escapeHtml(column.label)}</th>`).join('');
  const rows = students.map(student => `<tr>${STUDENT_DETAILS_COLUMNS.map((column, index) => {
    const value = escapeHtml(studentDetailsValue(student, column.key));
    return index === 0 ? `<th scope="row">${value}</th>` : `<td>${value}</td>`;
  }).join('')}</tr>`).join('');
  const body = `<div class="student-print-document"><div class="broadsheet-heading"><span class="broadsheet-eyebrow">${escapeHtml(school)}</span><h4>Student details</h4><p>All matching learners in ${escapeHtml(className)} · ${escapeHtml(new Date().toLocaleDateString())}</p>${query ? `<p>Search: ${escapeHtml(query)}</p>` : ''}</div><div class="broadsheet-summary"><span><strong>${students.length}</strong> learners</span><span>All matching rows, including those beyond the screen display limit</span></div><table class="student-print-table"><colgroup>${columns}</colgroup><thead><tr>${headings}</tr></thead><tbody>${rows}</tbody></table></div>`;
  const css = '@page{size:A4 landscape;margin:8mm}html,body{margin:0;padding:0}body{font:8pt Arial,sans-serif;color:#111}.broadsheet-heading{text-align:center;break-after:avoid;margin:0 0 3mm}.broadsheet-eyebrow{font-weight:700;text-transform:uppercase;letter-spacing:.04em}.broadsheet-heading h4{font-size:15pt;margin:1mm 0}.broadsheet-heading p{margin:1mm 0}.broadsheet-summary{text-align:center;break-after:avoid;margin:0 0 3mm}.broadsheet-summary span{display:inline-block;margin:0 3mm}.student-print-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:7pt}.student-print-table th,.student-print-table td{border:1px solid #999;padding:1.5mm 1mm;text-align:center;vertical-align:middle;overflow-wrap:anywhere;word-break:break-word;white-space:normal;line-height:1.2}.student-print-table thead th{background:#e9eee7;font-weight:700;text-align:center}.student-print-table tbody th{text-align:left;font-weight:600}.student-print-table tbody tr:nth-child(even){background:#f7f8f4}.student-print-table thead{display:table-header-group}.student-print-table tr{break-inside:avoid;page-break-inside:avoid}';
  printTableDocument('Student details · ' + className, body, css);
}

/* Replace Staff screen-print behavior with a clean Staff Details table printout. */
function printStaffDetailsTableOnly() {
  if (!canManageStaffWorkspace()) return;
  const columns = StaffTransfer.columns(STAFF_FIELDS);
  const search = String(document.getElementById('staffSearch')?.value || '').trim();
  const query = search.toLowerCase();
  const records = DB.get(KEYS.staff,[]).filter(st => !query || columns.some(f=>String(st[f.key]||'').toLowerCase().includes(query)));
  if (!records.length) { alert('No staff match the current search.'); return; }
  const school = DB.get(KEYS.settings,{}).schoolName || 'School';
  const weights = {name:15,staffId:9,role:10,bankBranch:11,bankAccount:10,phone:10,email:14};
  const totalWidth = columns.reduce((sum, column) => sum + (weights[column.key] || 8), 0);
  const widths = columns.map(column => `<col style="width:${((weights[column.key] || 8) / totalWidth * 100).toFixed(2)}%">`).join('');
  const headings = columns.map(column => `<th scope="col">${escapeHtml(column.label)}</th>`).join('');
  const rows = records.map(st => `<tr>${columns.map((column, index) => {
    const value = escapeHtml(String(st[column.key] || '—'));
    return index === 0 ? `<th scope="row">${value}</th>` : `<td>${value}</td>`;
  }).join('')}</tr>`).join('');
  const body = `<div class="staff-print-document"><div class="broadsheet-heading"><span class="broadsheet-eyebrow">${escapeHtml(school)}</span><h4>Staff details</h4><p>${escapeHtml(new Date().toLocaleDateString())}</p>${search ? `<p>Search: ${escapeHtml(search)}</p>` : ''}</div><div class="broadsheet-summary"><span><strong>${records.length}</strong> staff members</span><span>All matching rows, including those beyond the screen display limit</span></div><table class="staff-print-table"><colgroup>${widths}</colgroup><thead><tr>${headings}</tr></thead><tbody>${rows}</tbody></table></div>`;
  const css = '@page{size:A3 landscape;margin:8mm}html,body{margin:0;padding:0}body{font:8pt Arial,sans-serif;color:#111}.broadsheet-heading{text-align:center;break-after:avoid;margin:0 0 3mm}.broadsheet-eyebrow{font-weight:700;text-transform:uppercase;letter-spacing:.04em}.broadsheet-heading h4{font-size:15pt;margin:1mm 0}.broadsheet-heading p{margin:1mm 0}.broadsheet-summary{text-align:center;break-after:avoid;margin:0 0 3mm}.broadsheet-summary span{display:inline-block;margin:0 3mm}.staff-print-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:6.5pt}.staff-print-table th,.staff-print-table td{border:1px solid #999;padding:1.5mm 1mm;text-align:center;vertical-align:middle;overflow-wrap:anywhere;word-break:break-word;white-space:normal;line-height:1.2}.staff-print-table thead th{background:#e9eee7;font-weight:700;text-align:center}.staff-print-table tbody th{text-align:left;font-weight:600}.staff-print-table tbody tr:nth-child(even){background:#f7f8f4}.staff-print-table thead{display:table-header-group}.staff-print-table tr{break-inside:avoid;page-break-inside:avoid}';
  printTableDocument('Staff details', body, css);
}

/* Keep the student table synchronized whenever the normal student renderer runs. */
const _schoolHubRenderStudents = renderStudents;
renderStudents = function() {
  const result = _schoolHubRenderStudents.apply(this, arguments);
  setTimeout(renderStudentDetailsTable, 0);
  return result;
};

setTimeout(() => {
  installStudentTabUpgrade();
  renderStudentDetailsTable();
}, 0);


/* ---------- Staff ---------- */
let editingStaffId = null;
let savingStaffId = null;

function imageUploadHelpHtml() {
  return '<details class="image-upload-help"><summary>How to upload an image</summary><p>Choose a JPG, PNG or WebP image from your device. For faster uploads, use a clear image under 2 MB; crop or rotate it in your device photo editor first.</p><p>Choose a new image to replace the current one. Use the Remove action where shown to delete a saved image. If upload fails, check your connection and try a smaller file. Check the preview, then use Sync Center to confirm the change reaches the cloud.</p></details>';
}
document.querySelectorAll('[data-image-upload-help]').forEach(host => { host.innerHTML = imageUploadHelpHtml(); });

function staffListDisplayHtml(st, saved = false) {
  return '<div class="staff-list-main"><strong>' + escapeHtml(st.name || 'Unnamed staff') + '</strong><div class="meta">' + escapeHtml(st.role || 'Teacher') + ' · Staff ID: ' + escapeHtml(st.staffId || '—') + '</div>' + (saved ? '<div class="staff-save-status" role="status">Saved on this device. Check Sync Center for cloud confirmation.</div>' : '') + '</div><div class="staff-list-actions">' + rowActionIcon('view', 'view-staff', 'data-id', st.id, 'staff member') + rowActionIcon('edit', 'edit-staff', 'data-id', st.id, 'staff member') + rowActionIcon('delete', 'del-staff', 'data-id', st.id, 'staff member') + '</div>';
}

function bindStaffDisplayActions(row) {
  row.querySelector('.view-staff')?.addEventListener('click', btn => showStaffDetails(btn.currentTarget.dataset.id));
  row.querySelector('.edit-staff')?.addEventListener('click', btn => {
    editingStaffId = btn.currentTarget.dataset.id;
    renderStaff();
    settleRecordRow('staffList', editingStaffId, 'edit');
  });
  row.querySelector('.del-staff')?.addEventListener('click', btn => deleteRecordsV40('staff', [String(btn.currentTarget.dataset.id)]));
}

function updateStaffSignaturePreview(row, staff) {
  const controls = row?.querySelector('.staff-signature-controls');
  if (!controls) return;
  let image = controls.querySelector('.staff-signature-preview');
  let remove = controls.querySelector('.remove-staff-signature');
  if (staff.signature) {
    if (!image) { image = document.createElement('img'); image.className = 'staff-signature-preview'; image.alt = ''; controls.prepend(image); }
    image.src = staff.signature;
    if (!remove) {
      remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'btn-text remove-staff-signature';
      remove.textContent = 'Remove signature'; remove.dataset.id = staff.id;
      image.after(remove);
      bindStaffSignatureRemoval(remove);
    }
    remove.disabled = !!controls.querySelector('.edit-staff-signature-input')?.disabled;
  } else { image?.remove(); remove?.remove(); }
}

function staffSignatureStatus(row, message) {
  const status = row?.querySelector('.staff-signature-status');
  if (status) status.textContent = message;
}

function bindStaffSignatureRemoval(button) {
  button.addEventListener('click', async () => {
    if (!canManageStaffWorkspace() || button.disabled) return;
    const row = button.closest('li');
    const signatureInput = row?.querySelector('.edit-staff-signature-input');
    if (signatureInput?.disabled) return;
    const staffList = DB.get(KEYS.staff, []);
    const staff = staffList.find(item => item.id === button.dataset.id);
    if (!staff) return;
    const oldUrl = staff.signatureUrl || staff.signature || '';
    const oldStoragePath = staff.signatureStoragePath || '';
    button.disabled = true;
    if (signatureInput) signatureInput.disabled = true;
    staff.signature = ''; staff.signatureUrl = ''; staff.signatureStoragePath = '';
    try { DB.set(KEYS.staff, staffList); }
    catch (error) { button.disabled = false; if (signatureInput) signatureInput.disabled = false; staffSignatureStatus(row, 'Could not remove the signature. Try again.'); return; }
    removeCachedLocalImage(imageCacheKey('staff', staff.id));
    updateStaffSignaturePreview(row, staff);
    staffSignatureStatus(row, 'Signature removed on this device. Waiting for cloud confirmation.');
    auditAction('update', 'staff-signature', staff.id, `Removed staff signature: ${staff.name || staff.id}`);
    try {
      if (!FIREBASE_ENABLED || !currentSchoolId) throw new Error('Cloud backup is unavailable.');
      await persistStaffSignature(staff.id, '');
      await Promise.all([oldStoragePath ? removeStoragePath(oldStoragePath) : removeStorageFile(oldUrl),removeImageManifest('staff', staff.id)]);
      staffSignatureStatus(row, 'Signature file removed. Check Sync Center for staff record confirmation.');
    } catch (error) {
      console.warn('Staff signature removal backup pending:', error);
      staffSignatureStatus(row, 'Signature removed on this device. Cloud confirmation is pending; check Sync Center.');
    } finally {
      if (signatureInput) signatureInput.disabled = false;
    }
  });
}

const STAFF_FIELDS = [
  { key: 'sex', label: 'Sex', type: 'select', options: [['M','Male'],['F','Female']] },
  { key: 'dob', label: 'Date of Birth', type: 'date' },
  { key: 'staffId', label: 'Staff ID', type: 'text' },
  { key: 'registeredNo', label: 'Registered No.', type: 'text' },
  { key: 'licenseNo', label: 'License No.', type: 'text' },
  { key: 'emisNo', label: 'EMIS No.', type: 'text' },
  { key: 'ssnitNo', label: 'SSNIT No.', type: 'text' },
  { key: 'ghanaCardId', label: 'Ghana Card ID', type: 'text' },
  { key: 'dateOfAppointment', label: 'Date of Appointment', type: 'date' },
  { key: 'datePostedToSchool', label: 'Date Posted to School', type: 'date' },
  { key: 'rank', label: 'Rank/Grade', type: 'select', options: [
    ['Pupil Teacher','Pupil Teacher'],
    ['Superintendent II','Superintendent II'],
    ['Superintendent I','Superintendent I'],
    ['Senior Superintendent II','Senior Superintendent II'],
    ['Senior Superintendent I','Senior Superintendent I'],
    ['Principal Superintendent','Principal Superintendent'],
    ['Assistant Director II','Assistant Director II'],
    ['Assistant Director I','Assistant Director I'],
    ['Deputy Director','Deputy Director'],
    ['Other','Other']
  ] },
  { key: 'notionalDate', label: 'Notional Date', type: 'date' },
  { key: 'substantiveDate', label: 'Substantive Date', type: 'date' },
  { key: 'academicQualification', label: 'Academic Qualification', type: 'select', options: StaffQualifications.options('academicQualification') },
  { key: 'professionalQualification', label: 'Professional Qualification', type: 'select', options: StaffQualifications.options('professionalQualification') },
  { key: 'bankBranch', label: 'Bank & Branch', type: 'text' },
  { key: 'bankAccount', label: 'Bank Account', type: 'text' },
  { key: 'phone', label: 'Phone', type: 'tel' },
  { key: 'email', label: 'Email', type: 'email' }
];

function staffFieldControl(f, value) {
  const val = value || '';
  if (f.type === 'select') {
    const legacy = StaffQualifications.choices[f.key] && val && !StaffQualifications.valid(f.key,val) ? `<option value="${escapeHtml(val)}" selected>Existing value: ${escapeHtml(val)}</option>` : '';
    const opts = legacy + (f.options || []).map(([v, label]) => `<option value="${escapeHtml(v)}" ${val === v ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('');
    return `<select class="edit-staff-${f.key}"><option value="">Select ${escapeHtml(f.label)}</option>${opts}</select>`;
  }
  return `<input type="${f.type}" class="edit-staff-${f.key}" value="${escapeHtml(val)}" ${f.key === 'staffId' ? 'placeholder="e.g. 001234" required' : ''}>`;
}


function canManageStaffWorkspace() {
  return sessionReady && sessionDataReady && (isHeadTeacher() || isActiveGuest());
}

function renderStaff() {
  const renderStarted = typeof performance !== 'undefined' ? performance.now() : 0;
  const list = document.getElementById('staffList');
  const count = document.getElementById('staffTableCount');
  const ready = canManageStaffWorkspace();
  ['exportStaffBtn', 'staffTemplateBtn', 'importStaffBtn', 'printStaffBtn'].forEach(id => { document.getElementById(id).disabled = !ready; });
  if (!ready) { list.innerHTML = '<p class="empty">Staff details are available to the Head Teacher once the workspace is ready.</p>'; count.textContent = ''; return; }
  const staff = DB.get(KEYS.staff, []);
  const columns = StaffTransfer.columns(STAFF_FIELDS);
  const search = document.getElementById('staffSearch').value.trim().toLowerCase();
  const visible = staff.filter(st => columns.some(f => String(st[f.key] || '').toLowerCase().includes(search)));
  count.textContent = 'Showing ' + Math.min(staffListVisibleCount, visible.length) + ' of ' + visible.length + ' matching staff · ' + staff.length + ' total';
  const header = columns.map(f => '<th scope="col">' + escapeHtml(f.label) + '</th>').join('');
  const tableRows = visible.slice(0, staffTableVisibleCount);
  const rows = tableRows.map(st => '<tr data-record-id="' + escapeHtml(String(st.id)) + '">' + columns.map(f => '<td>' + (f.key === 'name' ? '<span class="staff-name-text">' : '') + escapeHtml(String(st[f.key] || '—')) + (f.key === 'name' ? '</span>' : '') + '</td>').join('') +
    '<td class="staff-table-actions">' + rowActionIcon('view', 'view-staff', 'data-id', st.id, 'staff member') + rowActionIcon('edit', 'edit-staff', 'data-id', st.id, 'staff member') + rowActionIcon('delete', 'del-staff', 'data-id', st.id, 'staff member') + '</td></tr>').join('');
  list.innerHTML = visible.length ? '' : '<p class="empty">' + (staff.length ? 'No staff match your search.' : 'No staff yet. Add a staff member above or import a file.') + '</p>';
  const editor = document.createElement('ul');
  editor.className = 'list staff-editor-list';
  list.appendChild(editor);
  const editingIndex = visible.findIndex(st => st.id === editingStaffId);
  if (editingIndex >= staffListVisibleCount) staffListVisibleCount = editingIndex + 1;
  const editorRows = visible.slice(0, staffListVisibleCount);
  editorRows.forEach(st => {
    const li = document.createElement('li');
    li.dataset.recordId = String(st.id);
    if (editingStaffId === st.id) {
      const fieldInputs = STAFF_FIELDS.map(f =>
        `<label>${f.label}${f.key === 'staffId' ? ' <span class="required-mark">*</span>' : ''}${staffFieldControl(f, st[f.key])}</label>`
      ).join('');
      const sigPreview = st.signature
        ? `<img src="${st.signature}" alt="" class="staff-signature-preview">
           <button type="button" class="btn-text remove-staff-signature" data-id="${st.id}">Remove signature</button>`
        : '';
      li.innerHTML = `<div class="edit-row">
        <label>Full name <span class="required-mark">*</span>
          <input type="text" class="edit-staff-name" value="${escapeHtml(st.name)}" placeholder="Full name" required>
        </label>
        ${fieldInputs}
        <label>Role
          <select class="edit-staff-role">
            <option value="Teacher" ${st.role === 'Teacher' ? 'selected' : ''}>Teacher</option>
            <option value="Head Teacher" ${st.role === 'Head Teacher' ? 'selected' : ''}>Head Teacher</option>
            <option value="Assistant Head Teacher" ${st.role === 'Assistant Head Teacher' ? 'selected' : ''}>Assistant Head Teacher</option>
            <option value="Administrative Staff" ${st.role === 'Administrative Staff' ? 'selected' : ''}>Administrative Staff</option>
            <option value="Accountant" ${st.role === 'Accountant' ? 'selected' : ''}>Accountant</option>
            <option value="Cashier" ${st.role === 'Cashier' ? 'selected' : ''}>Cashier</option>
            <option value="Librarian" ${st.role === 'Librarian' ? 'selected' : ''}>Librarian</option>
            <option value="Cook" ${st.role === 'Cook' ? 'selected' : ''}>Cook</option>
            <option value="Cleaner" ${st.role === 'Cleaner' ? 'selected' : ''}>Cleaner</option>
            <option value="Security" ${st.role === 'Security' ? 'selected' : ''}>Security</option>
            <option value="Driver" ${st.role === 'Driver' ? 'selected' : ''}>Driver</option>
            <option value="Other" ${st.role === 'Other' ? 'selected' : ''}>Other</option>
          </select>
        </label>
        <div class="staff-signature-controls">
          ${sigPreview}
          <label>Signature
            <input type="file" class="edit-staff-signature-input" accept="image/*" data-staff="${st.id}">
          </label>
          ${imageUploadHelpHtml()}
          <p class="staff-signature-status" role="status" aria-live="polite"></p>
        </div>
        <p class="edit-staff-validation form-validation" role="alert"></p>
        <div class="edit-actions">
          <button class="save-btn save-staff" data-id="${st.id}">Update</button>
          <button class="cancel-btn cancel-staff" data-dismiss-ui>Cancel</button>
        </div>
      </div>`;
    }
    if (editingStaffId !== st.id) {
      li.innerHTML = staffListDisplayHtml(st);
    }
    editor.appendChild(li);
  });

  if (visible.length > editorRows.length) {
    const pagination = document.createElement('div');
    pagination.className = 'student-results-pagination staff-results-pagination';
    pagination.innerHTML = '<p class="hint" role="status">Showing ' + editorRows.length + ' of ' + visible.length + ' matching staff.</p><button type="button" id="staffListMoreBtn">Show ' + Math.min(STAFF_RESULTS_PAGE_SIZE, visible.length - editorRows.length) + ' more staff</button>';
    list.appendChild(pagination);
    pagination.querySelector('#staffListMoreBtn').addEventListener('click', () => {
      staffListVisibleCount += STAFF_RESULTS_PAGE_SIZE;
      renderStaff();
    });
  }

  const tableSection = document.createElement('div');
  tableSection.innerHTML = '<div class="staff-data-toolbar"><strong>Staff details table</strong><button type="button" id="toggleStaffTableBtn" aria-controls="staffDetailsTablePanel" aria-expanded="' + staffTableVisible + '">' + (staffTableVisible ? 'Hide table' : 'Show table') + '</button></div><div id="staffDetailsTablePanel"' + (staffTableVisible ? '' : ' hidden') + '><p class="hint">Scroll sideways to see all staff details.</p><div class="table-scroll staff-table-scroll" tabindex="0" role="region" aria-label="Staff details, scroll horizontally for more columns"><table class="grades-table staff-details-table"><caption class="sr-only">Staff details</caption><thead><tr>' + header + '<th scope="col">Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    (visible.length > tableRows.length ? '<p class="hint" role="status">Showing ' + tableRows.length + ' of ' + visible.length + ' matching staff in this table.</p><button type="button" id="staffTableMoreBtn">Show ' + Math.min(STAFF_RESULTS_PAGE_SIZE, visible.length - tableRows.length) + ' more staff</button>' : '') + '</div>';
  list.appendChild(tableSection);
  document.getElementById('toggleStaffTableBtn').addEventListener('click', event => {
    staffTableVisible = !staffTableVisible;
    document.getElementById('staffDetailsTablePanel').hidden = !staffTableVisible;
    event.currentTarget.textContent = staffTableVisible ? 'Hide table' : 'Show table';
    event.currentTarget.setAttribute('aria-expanded', String(staffTableVisible));
  });
  tableSection.querySelector('#staffTableMoreBtn')?.addEventListener('click', () => {
    staffTableVisibleCount += STAFF_RESULTS_PAGE_SIZE;
    renderStaff();
  });

  list.querySelectorAll('.view-staff').forEach(btn => {
    btn.addEventListener('click', () => showStaffDetails(btn.dataset.id));
  });
  list.querySelectorAll('.edit-staff').forEach(btn => {
    btn.addEventListener('click', () => { editingStaffId = btn.dataset.id; renderStaff(); settleRecordRow('staffList', editingStaffId, 'edit'); });
  });
  list.querySelectorAll('.cancel-staff').forEach(btn => {
    btn.addEventListener('click', () => { const id = editingStaffId; editingStaffId = null; renderStaff(); settleRecordRow('staffList', id, 'cancel'); });
  });
  list.querySelectorAll('.edit-staff-signature-input').forEach(input => {
    input.addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file || input.disabled) return;
      input.disabled = true;
      const row = input.closest('li');
      const existingRemove = row?.querySelector('.remove-staff-signature');
      if (existingRemove) existingRemove.disabled = true;
      const staffId = input.dataset.staff;
      const assetPath = schoolAssetPath(file, 'signatures', staffId);
      const existingStaff = DB.get(KEYS.staff, []).find(x => x.id === staffId);
      const oldStoragePath = existingStaff ? (existingStaff.signatureStoragePath || '') : '';
      const cacheKey = imageCacheKey('staff', staffId);
      try {
        const dataUrl = await fileToDataUrl(file);
        if (!isDataImage(dataUrl)) throw new Error('The selected file is not a readable image.');
        await cacheLocalImageWithMeta(cacheKey, dataUrl, { storagePath: assetPath, sourceUrl: '', updatedAt: new Date().toISOString() });
        const staffList = DB.get(KEYS.staff, []);
        const st = staffList.find(x => x.id === staffId);
        if (!st) throw new Error('Staff record not found.');
        st.signature = dataUrl; st.signatureUrl = ''; st.signatureStoragePath = assetPath;
        DB.set(KEYS.staff, staffList);
        updateStaffSignaturePreview(row, st);
        staffSignatureStatus(row, 'Signature saved on this device. Waiting for cloud confirmation.');
        auditAction('update', 'staff-signature', staffId, `Updated staff signature: ${st.name || staffId}`);
        try {
          if (!FIREBASE_ENABLED || !currentSchoolId) throw new Error('Cloud backup is unavailable.');
          const url = await uploadSchoolAsset(file, 'signatures', staffId);
          const latestStaff = DB.get(KEYS.staff, []); const latest = latestStaff.find(x => x.id === staffId);
          if (latest) { latest.signature = dataUrl; latest.signatureUrl = url || ''; latest.signatureStoragePath = assetPath; }
          DB.set(KEYS.staff, latestStaff);
          await persistStaffSignature(staffId, url || '', assetPath);
          await upsertImageManifest('staff', staffId, { storagePath: assetPath, sourceUrl: url || '', storageUpdatedAt: new Date().toISOString() });
          if (oldStoragePath && oldStoragePath !== assetPath) await removeStoragePath(oldStoragePath);
          staffSignatureStatus(row, 'Signature file uploaded. Check Sync Center for staff record confirmation.');
        } catch (cloudError) { console.warn('Staff signature cloud backup pending:', cloudError); staffSignatureStatus(row, 'Signature saved on this device. Cloud backup is pending; check Sync Center.'); }
      } catch (err) { staffSignatureStatus(row, 'Could not save the signature locally. Your staff edits are still here; try again.'); }
      finally {
        input.value = ''; input.disabled = false;
        const remove = row?.querySelector('.remove-staff-signature');
        if (remove) remove.disabled = false;
      }
    });
  });
  list.querySelectorAll('.remove-staff-signature').forEach(bindStaffSignatureRemoval);
  list.querySelectorAll('.save-staff').forEach(btn => {
    btn.addEventListener('click', () => {
      if (!canManageStaffWorkspace() || savingStaffId) return;
      const li = btn.closest('li');
      const validation = li.querySelector('.edit-staff-validation');
      const name = li.querySelector('.edit-staff-name').value.trim();
      const staffIdValue = li.querySelector('.edit-staff-staffId').value.trim();
      if (!name || !staffIdValue) {
        validation.textContent = !name && !staffIdValue ? 'Full name and Staff ID are required.' : (!name ? 'Full name is required.' : 'Staff ID is required.');
        validation.classList.add('show');
        return;
      }
      validation.classList.remove('show');
      const staffList = DB.get(KEYS.staff, []); const st = staffList.find(x => x.id === btn.dataset.id);
      if (!st) { validation.textContent = 'Staff record no longer exists. Refresh the list.'; validation.classList.add('show'); return; }
      const previousName = st.name, previousRole = st.role;
      const updated = { ...st, name, role: li.querySelector('.edit-staff-role').value };
      STAFF_FIELDS.forEach(f => { updated[f.key] = li.querySelector(`.edit-staff-${f.key}`).value.trim(); });
      staffList[staffList.indexOf(st)] = updated;
      savingStaffId = updated.id;
      btn.disabled = true;
      try {
        DB.set(KEYS.staff, staffList);
      } catch (error) {
        validation.textContent = 'Could not save this staff member. Your entries are still here; try again.';
        validation.classList.add('show');
        btn.disabled = false;
        savingStaffId = null;
        return;
      }
      savingStaffId = null;
      auditAction('update', 'staff', updated.id, `Updated staff: ${updated.name}`);
      editingStaffId = null;
      const completedDialog = typeof window !== 'undefined' && window.SchoolHubRecordEditors?.finishStaffSave?.(updated.id, updated) || false;
      if (!completedDialog) {
        li.innerHTML = staffListDisplayHtml(updated, true);
        bindStaffDisplayActions(li);
      }
      const tableRow = Array.from(list.querySelectorAll('.staff-details-table tbody tr[data-record-id]')).find(row => row.dataset.recordId === String(updated.id));
      if (tableRow) columns.forEach((field, index) => {
        const cell = tableRow.cells[index];
        if (cell) cell.textContent = String(updated[field.key] || '—');
      });
      if (previousName !== updated.name || previousRole !== updated.role) {
        renderClasses();
        refreshHeadTeacherSelect();
      }
      if (!completedDialog) {
        li.tabIndex = -1;
        li.focus({ preventScroll: true });
      }
    });
  });
  list.querySelectorAll('.del-staff').forEach(btn => {
    btn.addEventListener('click', () => deleteRecordsV40('staff', [String(btn.dataset.id)]));
  });
  recordScreenRender('Staff', renderStarted, editorRows.length);
}

function showStaffDetails(staffId) {
  if (!canManageStaffWorkspace()) return;
  const st = DB.get(KEYS.staff, []).find(x => x.id === staffId);
  if (!st) return;
  const content = document.getElementById('staffDetailsContent');
  if (!content) return;
  const sexLabel = st.sex === 'M' ? 'Male' : (st.sex === 'F' ? 'Female' : '—');
  const rows = [
    ['Full name', st.name || '—'],
    ['Sex', sexLabel],
    ['DOB', st.dob || '—'],
    ['Staff ID', st.staffId || '—'],
    ['Registered No.', st.registeredNo || '—'],
    ['License No.', st.licenseNo || '—'],
    ['EMIS No.', st.emisNo || '—'],
    ['SSNIT No.', st.ssnitNo || '—'],
    ['Ghana Card ID', st.ghanaCardId || '—'],
    ['Date of Appointment', st.dateOfAppointment || '—'],
    ['Date Posted to School', st.datePostedToSchool || '—'],
    ['Rank/Grade', st.rank || '—'],
    ['Notional Date', st.notionalDate || '—'],
    ['Substantive Date', st.substantiveDate || '—'],
    ['Academic Qualification', st.academicQualification || '—'],
    ['Professional Qualification', st.professionalQualification || '—'],
    ['Bank & Branch', st.bankBranch || '—'],
    ['Bank Account', st.bankAccount || '—'],
    ['Phone', st.phone || '—'],
    ['Email', st.email || '—'],
    ['Role', st.role || 'Staff']
  ];
  content.innerHTML = rows.map(([label, value]) => `<div class="staff-detail-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join('') +
    (st.signature ? `<img src="${st.signature}" alt="Staff signature" class="staff-detail-signature">` : '<p class="hint" style="text-align:center;margin:14px 0 0;">No signature uploaded.</p>');
  document.getElementById('staffDetailsDialog').classList.remove('hidden');
}

function closeStaffDetails() {
  const dialog = document.getElementById('staffDetailsDialog');
  if (dialog) dialog.classList.add('hidden');
}

const toggleAddStaffBtn = document.getElementById('toggleAddStaffBtn');
const addStaffForm = document.getElementById('addStaffForm');
if (toggleAddStaffBtn && addStaffForm) {
  toggleAddStaffBtn.addEventListener('click', () => {
    const open = addStaffForm.classList.toggle('hidden') === false;
    toggleAddStaffBtn.textContent = open ? 'Collapse' : 'Expand';
    toggleAddStaffBtn.setAttribute('aria-expanded', String(open));
  });
}
function installStaffOnboardingToggles() {
  for (const [buttonId, panelId, title] of [['toggleBulkStaffBtn','staffBulkAddSection','Bulk add'],['toggleStaffExcelBtn','staffExcelForm','Excel template']]) {
    const button = document.getElementById(buttonId), panel = document.getElementById(panelId);
    if (!button || !panel) continue;
    button.addEventListener('click', () => {
      const open = panel.classList.toggle('hidden') === false;
      button.textContent = open ? 'Collapse' : 'Expand';
      button.setAttribute('aria-expanded', String(open));
      button.setAttribute('aria-label', (open ? 'Collapse ' : 'Expand ') + title);
    });
  }
}
installStaffOnboardingToggles();
const staffDetailsCloseBtn = document.getElementById('staffDetailsCloseBtn');
if (staffDetailsCloseBtn) staffDetailsCloseBtn.addEventListener('click', closeStaffDetails);
const staffDetailsDialog = document.getElementById('staffDetailsDialog');
if (staffDetailsDialog) staffDetailsDialog.addEventListener('click', e => { if (e.target === staffDetailsDialog) closeStaffDetails(); });

document.getElementById('addStaffBtn').addEventListener('click', async () => {
  if (!requireHeadTeacher('manage staff')) return;
  const nameInput = document.getElementById('newStaffName');
  const staffIdInput = document.getElementById('newStaff_staffId');
  const validation = document.getElementById('addStaffValidation');
  const name = nameInput.value.trim();
  const staffIdValue = staffIdInput.value.trim();
  if (!name || !staffIdValue) {
    validation.textContent = !name && !staffIdValue ? 'Full name and Staff ID are required before the staff member can be added.' : (!name ? 'Full name is required before the staff member can be added.' : 'Staff ID is required before the staff member can be added.');
    validation.classList.add('show');
    if (!name) nameInput.focus(); else staffIdInput.focus();
    return;
  }
  validation.classList.remove('show');
  const role = document.getElementById('newStaffRole').value;
  const values = {};
  STAFF_FIELDS.forEach(f => { values[f.key] = document.getElementById('newStaff_' + f.key).value.trim(); });
  const token=sessionGeneration,userId=currentUid,schoolId=currentSchoolId,button=document.getElementById('addStaffBtn');
  if(button.disabled)return;
  if(FIREBASE_ENABLED&&!isActiveGuest()&&(!sessionReady||!sessionDataReady||cloudHydrationInProgress||currentStatus!=='active')){alert('School data is still synchronizing. Keep the form open and retry when ready.');return;}
  let file=null;
  const existingStaff = DB.get(KEYS.staff, []).find(s => String(s.staffId || '').trim().toLowerCase() === staffIdValue.toLowerCase());
  if (existingStaff) {
    validation.textContent = `Staff ID ${staffIdValue} is already assigned to ${existingStaff.name || 'another staff member'}. Use a unique Staff ID.`;
    validation.classList.add('show'); staffIdInput.focus(); return;
  }
  const staffId=uid();let signaturePath='',signatureDataUrl='',signatureUrl='',savedLocally=false;
  const controls=[...addStaffForm.querySelectorAll('input,select,button')],disabled=controls.map(c=>c.disabled);controls.forEach(c=>c.disabled=true);button.textContent='Saving…';
  try {
    SchoolHubStaffAddDraft.stash();file=await SchoolHubStaffAddDraft.file();
    if(!isCurrentSession(token,userId,schoolId))throw Error('Your account changed. Reopen Add Staff.');
    if(!requireHeadTeacher('manage staff'))return;
    signaturePath=file?schoolAssetPath(file,'signatures',staffId):'';
    if (file) { signatureDataUrl = await fileToDataUrl(file); if (!isDataImage(signatureDataUrl)) throw new Error('The selected signature file is not a readable image.'); await cacheLocalImageWithMeta(imageCacheKey('staff', staffId), signatureDataUrl, { storagePath: signaturePath, sourceUrl: '', updatedAt: new Date().toISOString() }); }
    if(!isCurrentSession(token,userId,schoolId))throw Error('Your account changed before saving.');
    const staffList = DB.get(KEYS.staff, []);
    if(staffList.some(s=>String(s.staffId||'').trim().toLowerCase()===staffIdValue.toLowerCase()))throw Error('That Staff ID was added while you were choosing the signature. Review the staff list.');
    const record = Object.assign({ id: staffId, name, role, signature: signatureDataUrl, signatureUrl: '', signatureStoragePath: signaturePath }, values);
    staffList.push(record); DB.set(KEYS.staff, staffList); savedLocally=true; auditAction('create', 'staff', record.id, `Added staff: ${record.name}`);
    SchoolHubStaffAddDraft.clear();
    nameInput.value = ''; STAFF_FIELDS.forEach(f => { document.getElementById('newStaff_' + f.key).value = ''; }); document.getElementById('newStaffSignature').value = ''; validation.classList.remove('show');
    renderStaff();
    addStaffForm.classList.add('hidden'); toggleAddStaffBtn.textContent = 'Expand'; toggleAddStaffBtn.setAttribute('aria-expanded', 'false');
    if (file) {
      try {
        signatureUrl = await uploadSchoolAsset(file, 'signatures', staffId); if(!isCurrentSession(token,userId,schoolId))return; const latestStaff = DB.get(KEYS.staff, []); const latest = latestStaff.find(x => x.id === staffId); if (latest) latest.signatureUrl = signatureUrl || ''; DB.set(KEYS.staff, latestStaff);
        await persistStaffSignature(staffId, signatureUrl || '', signaturePath); if(!isCurrentSession(token,userId,schoolId))return; await upsertImageManifest('staff', staffId, { storagePath: signaturePath, sourceUrl: signatureUrl || '', storageUpdatedAt: new Date().toISOString() });
      } catch (cloudError) { console.warn('New staff signature cloud backup pending:', cloudError); alert(`Staff member saved locally. Signature Firebase backup is pending.\n\n${cloudError.message || cloudError}`); }
    }
    renderStaff();
  } catch (err) { alert((savedLocally?'The staff member is saved on this device, but the form could not finish. Check the staff list before adding another copy. ':'The staff member was not saved. Your entered details are retained. ')+(err.message||err)); }
  finally { if(isCurrentSession(token,userId,schoolId)){controls.forEach((c,i)=>c.disabled=disabled[i]);button.textContent='Add Staff';} }
});



/* ---------- Inline Help / FAQ / Privacy / Terms / Refund ---------- */
const INLINE_DOCS = {
  faq: { title: 'Help & FAQ', templateId: 'inlineDocTemplateFaq' },
  guide: { title: 'Complete user guide', url: 'complete-user-guide.html' },
  privacy: { title: 'Privacy Notice', templateId: 'inlineDocTemplatePrivacy' },
  terms: { title: 'Terms of Use', templateId: 'inlineDocTemplateTerms' },
  refund: { title: 'Refund Policy', templateId: 'inlineDocTemplateRefund' }
};

let inlineDocReturnFocus = null;
function openInlineDoc(name) {
  const config = INLINE_DOCS[name];
  const dialog = document.getElementById('inlineDocDialog');
  const title = document.getElementById('inlineDocTitle');
  const body = document.getElementById('inlineDocBody');
  const template = config ? document.getElementById(config.templateId) : null;
  if (!config || !dialog || !title || !body || (!template && !config.url)) return;
  if (dialog.classList.contains('hidden')) inlineDocReturnFocus = document.activeElement;

  title.textContent = config.title;
  body.innerHTML = '';
  body.classList.toggle('inline-doc-guide', Boolean(config.url));
  if (config.url) {
    const frame = document.createElement('iframe');
    frame.className = 'inline-guide-frame';
    frame.title = config.title;
    frame.src = config.url;
    frame.addEventListener('load', () => {
      const guideDocument = frame.contentDocument;
      if (!guideDocument) return;
      guideDocument.documentElement.classList.add('embedded-guide');
      guideDocument.addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); closeInlineDoc(); }
      });
    });
    body.appendChild(frame);
  } else {
    body.appendChild(template.content.cloneNode(true));
    if (name === 'faq') window.initSchoolHubFaqFilters?.(body);
  }
  body.scrollTop = 0;
  dialog.classList.remove('hidden');
  document.getElementById('inlineDocCloseBtn')?.focus();

  const profileDropdown = document.getElementById('profileDropdown');
  if (profileDropdown) profileDropdown.classList.add('hidden');
}

function closeInlineDoc() {
  const dialog = document.getElementById('inlineDocDialog');
  if (dialog) dialog.classList.add('hidden');
  if (inlineDocReturnFocus?.isConnected) inlineDocReturnFocus.focus();
  inlineDocReturnFocus = null;
}

document.addEventListener('click', event => {
  const opener = event.target.closest('[data-inline-doc]');
  if (opener) {
    event.preventDefault();
    openInlineDoc(opener.dataset.inlineDoc);
    return;
  }
  if (event.target.id === 'inlineDocCloseBtn') {
    closeInlineDoc();
  }
});

const inlineDocDialog = document.getElementById('inlineDocDialog');
if (inlineDocDialog) {
  inlineDocDialog.addEventListener('click', event => {
    if (event.target === inlineDocDialog) closeInlineDoc();
  });
}
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && inlineDocDialog && !inlineDocDialog.classList.contains('hidden')) closeInlineDoc();
});


/* ---------- Staff spreadsheet controls ---------- */
function exportStaffWorkbook(templateOnly = false) {
  if (!canManageStaffWorkspace()) return;
  if (typeof XLSX === 'undefined') {
    if(exportStaffWorkbook.loading)return;
    exportStaffWorkbook.loading=true;
    const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
    window.SchoolHubLibraries.loadXlsx().then(() => {
      if(isCurrentSession(token,uid,school)&&canManageStaffWorkspace())exportStaffWorkbook(templateOnly);
    }).catch(error => alert('Could not open spreadsheet tools: ' + error.message))
      .finally(() => { exportStaffWorkbook.loading=false; });
    return;
  }
  const fields = StaffTransfer.columns(STAFF_FIELDS);
  const search = String(document.getElementById('staffSearch')?.value || '').trim().toLowerCase();
  const staff = templateOnly ? [] : DB.get(KEYS.staff, []).filter(st =>
    !search || fields.some(f => String(st[f.key] || '').toLowerCase().includes(search)));
  if (!templateOnly && !staff.length) { alert('No staff match the current search.'); return; }
  const rows = [fields.map(f => f.label), ...staff.map(st => fields.map(f => String(st[f.key] || '')))];
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  // Export identifiers, bank accounts and phone numbers as text, including leading zeros.
  Object.keys(sheet).filter(key => key[0] !== '!').forEach(key => { sheet[key].t = 's'; sheet[key].z = '@'; delete sheet[key].f; });
  sheet['!cols'] = fields.map(f => ({ wch: Math.max(18, Math.min(34, f.label.length + 6)) }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Staff');
  if (templateOnly) {
    const instructions = [
    ['Staff import instructions'],
    ['Full name and Staff ID are required for every row. Keep Staff IDs unique and formatted as text.'],
    ['Existing Staff IDs update their matching records. New Staff IDs add new records.'],
    ['Blank cells and omitted columns preserve existing details. No records are deleted.'],
    ['Signatures, class assignments and linked accounts stay unchanged.'],
    ['Enter dates as YYYY-MM-DD or use Excel date cells.'],
    ['Use the Staff sheet. Preview the import in SchoolHub before saving.'],
    ...fields.filter(f => f.options).map(f => [f.label, f.options.map(o => o[0]).join(', ')])
  ];
    const help = XLSX.utils.aoa_to_sheet(instructions); help['!cols'] = [{ wch: 105 }, { wch: 100 }];
    XLSX.utils.book_append_sheet(book, help, 'Instructions');
  }
  XLSX.writeFile(book, templateOnly ? 'SchoolHub_staff_template.xlsx' : 'SchoolHub_staff_' + new Date().toISOString().slice(0, 10) + '.xlsx');
}

function staffRowsFromWorkbook(book) {
  const sheet = book.Sheets[book.SheetNames.includes('Staff') ? 'Staff' : book.SheetNames[0]];
  if (!sheet || !sheet['!ref']) throw new Error('The staff sheet is empty.');
  const range = XLSX.utils.decode_range(sheet['!ref']);
  if (range.e.r - range.s.r > 5000 || range.e.c - range.s.c > 100) throw new Error('Import at most 5,000 staff rows and 100 columns at a time.');
  const rows = [];
  for (let r = range.s.r; r <= range.e.r; r++) {
    const row = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      const cell = sheet[XLSX.utils.encode_cell({r, c})];
      if (cell?.f) throw new Error('The staff sheet contains formulas. Paste their values before importing.');
      if (cell?.t === 'e') throw new Error('The staff sheet contains an Excel error. Correct it before importing.');
      if (cell?.t === 'd') {
        const date = cell.v instanceof Date ? cell.v : new Date(cell.v);
        if (!Number.isFinite(date.getTime())) throw new Error('The staff sheet contains an invalid date.');
        row.push(`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`);
      } else row.push(cell == null ? '' : String(cell.w ?? cell.v ?? ''));
    }
    rows.push(row);
  }
  return rows;
}

function clearStaffImport() {
  pendingStaffImport = null;
  const host = document.getElementById('staffImportPreview');
  host.innerHTML = ''; host.classList.add('hidden');
}

function showStaffImportPreview(rows) {
  const existing = DB.get(KEYS.staff, []);
  const result = StaffTransfer.plan(rows, existing, STAFF_FIELDS);
  const host = document.getElementById('staffImportPreview');
  host.classList.remove('hidden');
  pendingStaffImport = null;
  if (result.errors.length) {
    host.innerHTML = '<h3>Correct the file before importing</h3><p>No staff records have been changed.</p><ul>' + result.errors.slice(0, 30).map(error => '<li>' + escapeHtml(error) + '</li>').join('') + '</ul>' + (result.errors.length > 30 ? '<p>Showing the first 30 errors.</p>' : '') + '<button type="button" id="cancelStaffImport" data-dismiss-ui>Close</button>';
  } else {
    const added = result.changes.filter(c => !c.existingId).length;
    pendingStaffImport = { rows, snapshot: JSON.stringify(existing), token: sessionGeneration, schoolId: currentSchoolId, uid: currentUid };
    host.innerHTML = '<h3>Review staff import</h3><p>' + added + ' new staff; ' + (result.changes.length-added) + ' existing staff to update. Blank cells preserve existing details.</p><div class="table-scroll"><table class="grades-table"><thead><tr><th>Action</th><th>Staff ID</th><th>Full name</th></tr></thead><tbody>' + result.changes.map(c => '<tr><td>' + (c.existingId ? 'Update' : 'Add') + '</td><td>' + escapeHtml(c.values.staffId) + '</td><td>' + escapeHtml(c.values.name) + '</td></tr>').join('') + '</tbody></table></div><div class="staff-data-actions"><button type="button" id="applyStaffImport" class="btn-primary">Save imported staff</button><button type="button" id="cancelStaffImport" data-dismiss-ui>Cancel</button></div>';
    document.getElementById('applyStaffImport').addEventListener('click', async () => {
      const pending = pendingStaffImport;
      if (!pending || !canManageStaffWorkspace() || !isCurrentSession(pending.token, pending.uid, pending.schoolId)) { clearStaffImport(); return; }
      const latest = DB.get(KEYS.staff, []);
      if (JSON.stringify(latest) !== pending.snapshot) { showStaffImportPreview(pending.rows); alert('Staff details changed while this preview was open. Review the refreshed preview before saving.'); return; }
      const checked = StaffTransfer.plan(pending.rows, latest, STAFF_FIELDS);
      if (checked.errors.length) { showStaffImportPreview(pending.rows); return; }
      const mergedStaff = StaffTransfer.merge(latest, checked.changes, uid);
      const saveButton = document.getElementById('applyStaffImport');
      if (saveButton) { saveButton.disabled = true; saveButton.textContent = 'Saving to SchoolHub…'; }
      try {
        if (FIREBASE_ENABLED && currentSchoolId) {
          if (!isHeadTeacher() || currentStatus !== 'active' || cloudHydrationInProgress || !sessionDataReady) throw new Error('The school workspace is not ready for a cloud staff import. Please wait for synchronization to finish and try again.');
          const changedIds=new Set(checked.changes.map(change=>change.existingId).filter(Boolean));
          const addedIds=new Set(mergedStaff.filter(item=>!latest.some(old=>old.id===item.id)).map(item=>item.id));
          await saveEntityImport('staff',mergedStaff.filter(item=>changedIds.has(item.id)||addedIds.has(item.id)),latest);
          if (!isCurrentSession(pending.token, pending.uid, pending.schoolId)) return;
          setLastSyncedNow();
        }
        DB.set(KEYS.staff, mergedStaff, {skipCloudSync:true});
        auditAction('import', 'staff', '', 'Imported ' + checked.changes.length + ' staff records.');
        clearStaffImport(); editingStaffId = null;
        renderStaff(); renderClasses(); refreshHeadTeacherSelect();
        alert('Staff import saved to SchoolHub. ' + added + ' added; ' + (checked.changes.length-added) + ' updated.');
      } catch (error) {
        if (saveButton) { saveButton.disabled = false; saveButton.textContent = 'Save imported staff'; }
        alert('Staff import stopped. Your local staff list is unchanged; earlier rows may have reached the cloud. Reconnect and review before retrying.\n\n' + (error.message || error));
      }
    });
  }
  document.getElementById('cancelStaffImport').addEventListener('click', clearStaffImport);
  host.scrollIntoView({block:'start',behavior:'smooth'});
}

document.getElementById('checkStaffRecoveryBtn').addEventListener('click', async () => {
  if (!canManageStaffWorkspace()) return;
  const token = sessionGeneration, userId = currentUid, schoolId = currentSchoolId;
  const host = document.getElementById('staffRecoveryPreview');
  host.classList.remove('hidden'); host.textContent = 'Checking saved copies…';
  try {
    let candidates = [];
    for (const key of [recoveryKey(schoolId), recoveryKey(schoolId) + '__staff_repair_original']) {
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const backup = JSON.parse(raw);
      if (schoolId && String(backup.schoolId) === String(schoolId) && Array.isArray(backup.data?.staff)) candidates.push(...backup.data.staff);
    }
    if (schoolId) {
      const [school, cloud] = await Promise.all([schoolRef().get(), schoolRef().collection('staff').get()]);
      if (school.exists && Array.isArray(school.data().staff)) candidates.push(...school.data().staff);
      cloud.forEach(doc => candidates.push(Object.assign({}, doc.data(), { id: doc.id })));
    }
    if (!isCurrentSession(token, userId, schoolId)) return;
    const existing = DB.get(KEYS.staff, []);
    const knownIds = new Set(existing.map(s => String(s.id)));
    const knownStaffIds = new Set(existing.map(s => String(s.staffId || '').trim().toLowerCase()).filter(Boolean));
    const missing = [];
    for (const record of candidates.reverse()) {
      if (!record || !record.id || !record.name) continue;
      const id = String(record.id), staffId = String(record.staffId || '').trim().toLowerCase();
      if (knownIds.has(id) || (staffId && knownStaffIds.has(staffId))) continue;
      knownIds.add(id); if (staffId) knownStaffIds.add(staffId);
      missing.push(record);
    }
    host.innerHTML = '<h3>Staff recovery check</h3><p>' + (missing.length ? 'Found ' + missing.length + ' staff in saved copies who are not in the current list. Select only staff who should be restored.' : 'No additional staff found in this browser’s saved copies or the current cloud records. An older backup or another device may still have them.') + '</p>';
    missing.forEach((record, index) => {
      const label = document.createElement('label');
      label.innerHTML = '<input type="checkbox" data-recovery-index="' + index + '"> ' + escapeHtml(record.name) + ' · Staff ID: ' + escapeHtml(record.staffId || '—');
      host.appendChild(label);
    });
    if (!missing.length) return;
    const restore = document.createElement('button'); restore.type = 'button'; restore.textContent = 'Restore selected staff';
    host.appendChild(restore);
    restore.addEventListener('click', async () => {
      if (!isCurrentSession(token, userId, schoolId) || !canManageStaffWorkspace()) return;
      const selected = Array.from(host.querySelectorAll('input:checked')).map(el => missing[Number(el.dataset.recoveryIndex)]);
      if (!selected.length) return;
      const latest = DB.get(KEYS.staff, []);
      const additions = selected.filter(record => !latest.some(s => String(s.id) === String(record.id) || (record.staffId && String(s.staffId || '').trim().toLowerCase() === String(record.staffId).trim().toLowerCase())));
      try {
        if(FIREBASE_ENABLED&&currentSchoolId){
          if(navigator.onLine===false||offlineAuthenticatedMode)throw new Error('Reconnect before restoring staff.');
          const saved=[];
          for(const chunk of cloudChunk(additions,25)){
            const result=await safetyCall('restoreSchoolEntities',{field:'staff',records:stripImagesForCloud('staff',chunk),expectedSchoolId:currentSchoolId});
            saved.push(...(result.saved||[]));
          }
          additions.splice(0,additions.length,...saved.map(record=>({...record,signature:additions.find(item=>String(item.id)===String(record.id))?.signature||''})));
          if(!isCurrentSession(token,userId,schoolId))return;
          forgetDeletionVersions('staff',additions.map(record=>String(record.id)));
        }
        DB.set(KEYS.staff, latest.concat(additions), {skipCloudSync:true});
        host.textContent = additions.length + ' staff restored.';
        renderStaff(); renderClasses(); refreshHeadTeacherSelect();
      } catch (error) { host.textContent = 'Could not save restored staff: ' + error.message; }
    });
  } catch (error) {
    if (isCurrentSession(token, userId, schoolId)) host.textContent = 'Could not finish the recovery check: ' + error.message;
  }
});
document.getElementById('printStaffBtn').addEventListener('click', printStaffDetailsTableOnly);
document.getElementById('staffSearch').addEventListener('input', () => {
  staffListVisibleCount = STAFF_RESULTS_PAGE_SIZE;
  staffTableVisibleCount = STAFF_RESULTS_PAGE_SIZE;
  renderStaff();
});
document.getElementById('exportStaffBtn').addEventListener('click', () => exportStaffWorkbook(false));
document.getElementById('staffTemplateBtn').addEventListener('click', () => exportStaffWorkbook(true));
document.getElementById('importStaffBtn').addEventListener('click', () => {
  if (canManageStaffWorkspace()) document.getElementById('staffImportFile').click();
});
document.getElementById('staffImportFile').addEventListener('change', async event => {
  const file = event.target.files[0]; event.target.value = '';
  if (!file || !canManageStaffWorkspace()) return;
  clearStaffImport();
  const token = sessionGeneration, schoolId = currentSchoolId, userId = currentUid;
  try {
    if (file.size > 5 * 1024 * 1024) throw new Error('Choose a spreadsheet smaller than 5 MB.');
    if (!/\.(xlsx|xls|csv)$/i.test(file.name)) throw new Error('Choose an Excel or CSV file.');
    if (typeof XLSX === 'undefined') await window.SchoolHubLibraries.loadXlsx();
    const bytes = await file.arrayBuffer();
    if (!isCurrentSession(token, userId, schoolId) || !canManageStaffWorkspace()) return;
    const book = XLSX.read(bytes, { type:'array', cellDates:true, raw:true });
    showStaffImportPreview(staffRowsFromWorkbook(book));
  } catch (error) {
    if (isCurrentSession(token, userId, schoolId)) alert('Could not import staff: ' + error.message);
  }
});

/* ---------- Attendance: Students + Teachers + School Calendar ---------- */
function attendanceKey(classId, term, year, date) {
  return `${classId}__${term}__${year}__${date}`;
}

function teacherAttendanceKey(term, year, date) {
  return `${term}__${year}__${date}`;
}

function nonTeachingAttendanceKey(term, year, date) {
  return `nonTeaching__${teacherAttendanceKey(term, year, date)}`;
}

function calendarKey(term, year, date) {
  return `${term}__${year}__${date}`;
}

function termYearKey(term, year) {
  return term && year ? `${term}__${year}` : '';
}

function getTermDates(term, year) {
  const settings = DB.get(KEYS.settings, {});
  const targetTerm = term || settings.currentTerm;
  const targetYear = year || settings.currentYear;
  const key = termYearKey(targetTerm, targetYear);
  const map = settings.termDates && typeof settings.termDates === 'object' ? settings.termDates : {};

  const candidates = [
    map[key],
    map[encodeURIComponent(key)],
    settings.termDates && settings.termDates[targetTerm],
    settings.termDates && settings.termDates[String(targetYear)]
  ];
  for (const item of candidates) {
    if (item && item.start && item.end && parseDateOnly(item.start) && parseDateOnly(item.end)) {
      return { start: dateOnlyString(parseDateOnly(item.start)), end: dateOnlyString(parseDateOnly(item.end)) };
    }
  }

  // Backward-compatible support for older versions that stored one active
  // term range directly in Settings.
  const start = settings.termStartDate || settings.termOpens || settings.termStart || '';
  const end = settings.termEndDate || settings.termCloses || settings.termEnd || '';
  if (targetTerm === settings.currentTerm && targetYear === settings.currentYear && start && end && parseDateOnly(start) && parseDateOnly(end)) {
    return { start: dateOnlyString(parseDateOnly(start)), end: dateOnlyString(parseDateOnly(end)) };
  }
  return null;
}

function parseDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }
  const text = String(value).trim();
  if (!text) return null;

  // Primary storage format is yyyy-mm-dd from <input type="date">.
  let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return isNaN(d.getTime()) ? null : d;
  }

  // Accept dd/mm/yyyy and dd-mm-yyyy as a recovery path for older backups
  // or manually imported settings.
  m = text.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
  if (m) {
    const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    return isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function dateOnlyString(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function addDaysDateOnly(d, days) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + days);
  return x;
}

function isWeekdayDate(d) {
  const day = d.getDay();
  return day !== 0 && day !== 6;
}

function schoolCalendarRecordsForTerm(term, year) {
  const all = DB.get(KEYS.schoolCalendar, {});
  const prefix = `${term}__${year}__`;
  return Object.keys(all).filter(k => k.startsWith(prefix)).map(key => ({ key, date: key.slice(prefix.length), record: all[key] || {} }))
    .sort((a,b) => a.date.localeCompare(b.date));
}

function calendarRecord(term, year, date) {
  return DB.get(KEYS.schoolCalendar, {})[calendarKey(term, year, date)] || null;
}

function calculateTimesOpen(term, year, throughDate) {
  const dates = getTermDates(term, year);

  // Term dates are authoritative. If an older workspace has attendance
  // records but no saved term range, use the earliest/latest recorded open
  // attendance dates as a temporary recovery range instead of displaying 0
  // and suppressing every ratio. The Setup term dates should still be set for
  // a complete academic-calendar calculation.
  let start = dates ? parseDateOnly(dates.start) : null;
  let end = dates ? parseDateOnly(dates.end) : null;

  if (!start || !end) {
    const datesFound = [];
    const allStudentAttendance = DB.get(KEYS.attendance, {});
    const studentRecords = Object.keys(allStudentAttendance).filter(k => k.indexOf(`__${term}__${year}__`) !== -1).map(key => ({ key, date: key.split('__').slice(-1)[0], record: allStudentAttendance[key] || {} }));
    const teacherRecords = teacherAttendanceRecordsForTerm(term, year);
    studentRecords.concat(teacherRecords).forEach(item => {
      if (item && item.date && attendanceDayType(term, year, item.date) === 'open') datesFound.push(item.date);
    });
    schoolCalendarRecordsForTerm(term, year).forEach(item => {
      if (item && item.date && String(item.record.type || '').toLowerCase() === 'open') datesFound.push(item.date);
    });
    const parsed = datesFound.map(parseDateOnly).filter(Boolean).sort((a,b) => a - b);
    if (parsed.length) { start = parsed[0]; end = parsed[parsed.length - 1]; }
  }

  if (!start || !end || start > end) return 0;
  let limit = end;
  if (throughDate) {
    const t = parseDateOnly(throughDate) || new Date();
    if (t < limit) limit = t;
  } else {
    const today = new Date();
    const todayOnly = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    if (todayOnly < limit && todayOnly >= start) limit = todayOnly;
    if (todayOnly < start) return 0;
  }
  if (limit < start) return 0;
  const exceptions = new Map(schoolCalendarRecordsForTerm(term, year).map(x => [x.date, String(x.record.type || '').toLowerCase()]));
  let count = 0;
  for (let d = new Date(start); d <= limit; d = addDaysDateOnly(d, 1)) {
    if (!isWeekdayDate(d)) continue;
    const type = exceptions.get(dateOnlyString(d));
    if (type === 'holiday' || type === 'midterm' || type === 'strike') continue;
    count++;
  }
  return count;
}

function calendarLabel(type) {
  if (type === 'holiday') return 'Holiday';
  if (type === 'midterm') return 'Midterm';
  if (type === 'strike') return 'Strike';
  if (type === 'weekend') return 'Weekend';
  if (type === 'outside') return 'Outside Term';
  if (type === 'event') return 'School Event';
  return 'School Open';
}

function attendanceDayType(term, year, date) {
  const parsed = parseDateOnly(date);
  if (!parsed) return 'outside';
  const range = getTermDates(term, year);
  if (dateOnlyString(parsed) !== date || (range && (range.start > range.end || date < range.start || date > range.end))) return 'outside';
  if (!isWeekdayDate(parsed)) return 'weekend';
  const rec = calendarRecord(term, year, date);
  const type = rec && rec.type ? String(rec.type).toLowerCase() : 'open';
  return type === 'event' ? 'open' : type;
}

function attendanceWriteDayType(term, year, date) {
  const settings = DB.get(KEYS.settings, {});
  if (term !== settings.currentTerm || year !== settings.currentYear || !getTermDates(term, year)) return 'outside';
  return attendanceDayType(term, year, date);
}

function attendanceNearestOpenDate(term, year, requested) {
  const range = getTermDates(term, year);
  if (!range || range.start > range.end) return '';
  const dates = attendanceOpenDates(term, year, range.end);
  if (!dates.length) return '';
  const target = requested && /^\d{4}-\d{2}-\d{2}$/.test(requested) && dateOnlyString(parseDateOnly(requested)) === requested ? requested : attendanceDateToday();
  if (dates.includes(target)) return target;
  if (target <= dates[0]) return dates[0];
  if (target >= dates[dates.length - 1]) return dates[dates.length - 1];
  const time = Date.parse(target + 'T12:00:00Z');
  return dates.reduce((best, date) => Math.abs(Date.parse(date + 'T12:00:00Z') - time) < Math.abs(Date.parse(best + 'T12:00:00Z') - time) ? date : best);
}

function attendanceSelectedOpenDate(input) {
  const settings = DB.get(KEYS.settings, {});
  const range = getTermDates(settings.currentTerm, settings.currentYear);
  if (range) { input.min = range.start; input.max = range.end; }
  else { input.removeAttribute('min'); input.removeAttribute('max'); }
  const date = attendanceNearestOpenDate(settings.currentTerm, settings.currentYear, input.value || attendanceDateToday());
  input.value = date;
  return date;
}

function attendanceDateToday() {
  const d = new Date();
  return dateOnlyString(d);
}

function attendanceRecordHasMarks(record, teacher = false) {
  const entries = record?.entries || record || {};
  const valid = teacher ? ['P', 'A', 'L', 'E', 'O', 'S'] : ['P', 'A', 'L'];
  return Object.values(entries).some(value => valid.includes(String(value || '').trim().toUpperCase()));
}

function attendanceRecordsForTerm(classId, term, year) {
  const all = DB.get(KEYS.attendance, {});
  const prefix = `${classId}__${term}__${year}__`;
  return Object.keys(all).filter(k => k.startsWith(prefix) && attendanceRecordHasMarks(all[k])).map(key => ({ key, date: key.slice(prefix.length), record: all[key] || {} }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function attendanceSummary(classId, term, year) {
  const students = getAccessibleStudents().filter(s => s.classId === classId);
  const records = attendanceRecordsForTerm(classId, term, year);
  const summary = {};
  students.forEach(st => summary[st.id] = { present: 0, absent: 0, late: 0, total: 0, recorded: 0 });
  records.forEach(({ record, date }) => {
    if (attendanceDayType(term, year, date) !== 'open') return;
    const entries = record.entries || record;
    students.forEach(st => {
      const status = entries && entries[st.id] ? String(entries[st.id]).toUpperCase() : '';
      if (!status) return;
      summary[st.id].recorded++;
      if (status === 'P') summary[st.id].present++;
      else if (status === 'L') summary[st.id].late++;
      else if (status === 'A') summary[st.id].absent++;
      summary[st.id].total = summary[st.id].present + summary[st.id].late;
    });
  });
  return { records, summary };
}

function teacherAttendanceRecordsForTerm(term, year) {
  const all = DB.get(KEYS.teacherAttendance, {});
  const prefix = `${term}__${year}__`;
  return Object.keys(all).filter(k => k.startsWith(prefix) && attendanceRecordHasMarks(all[k], true))
    .map(key => ({ key, date: key.slice(prefix.length), record: all[key] || {} }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function nonTeachingAttendanceRecordsForTerm(term, year) {
  const all = DB.get(KEYS.teacherAttendance, {});
  const prefix = `nonTeaching__${term}__${year}__`;
  return Object.keys(all).filter(key => key.startsWith(prefix) && attendanceRecordHasMarks(all[key], true))
    .map(key => ({ key, date: key.slice(prefix.length), record: all[key] || {} }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function isTeacherStaffRecord(st) {
  const role = String(st && st.role || '').toLowerCase().replace(/\s+/g, '');
  // A Head Teacher is also a teaching staff member and must be included in
  // teacher attendance and the average teacher attendance ratio. Assistant
  // Head Teachers are included too when their Staff role identifies them as
  // teaching staff.
  return role === 'teacher' || role === 'headteacher' || role === 'assistantheadteacher'
    || role.includes('teacher');
}

function isNonTeachingStaffRecord(st) {
  return Boolean(st && st.id && String(st.role || '').trim()) && !isTeacherStaffRecord(st);
}

function ensureHeadTeacherStaffRecord() {
  if (!isHeadTeacher() || !currentUid || !currentSchoolId) return Promise.resolve(null);

  const settings = DB.get(KEYS.settings, {});
  let staffList = DB.get(KEYS.staff, []);
  const authUser = firebase.auth().currentUser;
  const accountEmail = String((currentUserData && currentUserData.email) || (authUser && authUser.email) || '').trim().toLowerCase();
  const accountName = String((currentUserData && (currentUserData.displayName || currentUserData.name)) || (authUser && authUser.displayName) || '').trim().toLowerCase();
  let staff = staffList.find(s => s.userUid === currentUid);

  // Also recognize an existing Staff record by the Head Teacher's account
  // email or display name, preventing duplicate personnel records after an
  // older version was used before account-to-Staff linking.
  if (!staff && accountEmail) staff = staffList.find(s => String(s.email || '').trim().toLowerCase() === accountEmail) || null;
  if (!staff && accountName) staff = staffList.find(s => String(s.name || '').trim().toLowerCase() === accountName) || null;

  // If the Head Teacher was already selected in Setup, reuse that Staff
  // record and establish the missing account link rather than creating a
  // duplicate.
  if (!staff && settings.headTeacherId) {
    staff = staffList.find(s => s.id === settings.headTeacherId) || null;
  }

  if (staff) {
    const originalStaff=JSON.parse(JSON.stringify(staff));
    let changed = false;
    if (staff.userUid !== currentUid) { staff.userUid = currentUid; changed = true; }
    if (!staff.email) {
      const email = currentUserData && currentUserData.email
        ? currentUserData.email
        : (firebase.auth().currentUser && firebase.auth().currentUser.email) || '';
      if (email) { staff.email = email; changed = true; }
    }
    if (!staff.role || !String(staff.role).toLowerCase().includes('teacher')) {
      staff.role = 'Head Teacher';
      changed = true;
    }
    const needsSettingsLink=settings.headTeacherId!==staff.id;
    if (changed||needsSettingsLink||currentUserData?.staffId!==staff.id) {
      return safetyCall('ensureHeadStaffLink',{record:stripImagesForCloud('staff',staff),base:stripImagesForCloud('staff',originalStaff),expectedSchoolId:currentSchoolId})
        .then(() => {
          if(changed)DB.set(KEYS.staff,staffList,{skipCloudSync:true});
          if(needsSettingsLink){settings.headTeacherId=staff.id;DB.set(KEYS.settings,settings);}
          return staff;
        });
    }
    return Promise.resolve(staff);
  }

  const email = String((currentUserData && currentUserData.email) || (authUser && authUser.email) || '').trim();
  const displayName = String((currentUserData && (currentUserData.displayName || currentUserData.name)) || (authUser && authUser.displayName) || '').trim();
  const fallbackName = displayName || staffNameFromMember({ email }) || 'Head Teacher';
  const staffId = uid();
  staff = {
    id: staffId,
    userUid: currentUid,
    email,
    name: fallbackName,
    role: 'Head Teacher',
    dob: '', staffId: '', registeredNo: '', licenseNo: '', ssnitNo: '',
    ghanaCardId: '', dateOfAppointment: '', datePostedToSchool: '', rank: '', phone: '',
    signature: '', signatureUrl: '', signatureStoragePath: '',
    createdAt: new Date().toISOString()
  };

  return safetyCall('ensureHeadStaffLink',{record:stripImagesForCloud('staff',staff),base:null,expectedSchoolId:currentSchoolId})
    .then(() => {
      staffList.push(staff);DB.set(KEYS.staff,staffList,{skipCloudSync:true});
      settings.headTeacherId=staffId;DB.set(KEYS.settings,settings);
      return staff;
    });
}

function teacherAttendanceSummary(term, year) {
  const staff = DB.get(KEYS.staff, []).filter(isTeacherStaffRecord);
  const records = teacherAttendanceRecordsForTerm(term, year);
  const summary = {};
  staff.forEach(st => summary[st.id] = { present: 0, absent: 0, late: 0, total: 0, excused: 0, leave: 0, strike: 0, recorded: 0 });
  records.forEach(({ record, date }) => {
    if (attendanceDayType(term, year, date) !== 'open') return;
    const entries = record.entries || record;
    staff.forEach(st => {
      const status = entries && entries[st.id] ? String(entries[st.id]).toUpperCase() : '';
      if (!status) return;
      summary[st.id].recorded++;
      if (status === 'P') summary[st.id].present++;
      else if (status === 'L') summary[st.id].late++;
      else if (status === 'A') summary[st.id].absent++;
      else if (status === 'E') summary[st.id].excused++;
      else if (status === 'O') summary[st.id].leave++;
      else if (status === 'S') summary[st.id].strike++;
      summary[st.id].total = summary[st.id].present + summary[st.id].late;
    });
  });
  return { records, summary };
}

function nonTeachingAttendanceSummary(term, year) {
  const staff = DB.get(KEYS.staff, []).filter(isNonTeachingStaffRecord);
  const records = nonTeachingAttendanceRecordsForTerm(term, year);
  const summary = {};
  staff.forEach(person => summary[person.id] = { present:0, absent:0, late:0, total:0, excused:0, leave:0, strike:0, recorded:0 });
  records.forEach(({record,date}) => {
    if (date > attendanceDateToday() || attendanceDayType(term, year, date) !== 'open') return;
    const entries = record.entries || record;
    staff.forEach(person => {
      const status = String(entries?.[person.id] || '').toUpperCase();
      if (!status) return;
      const row = summary[person.id];
      row.recorded++;
      if (status === 'P') row.present++;
      else if (status === 'L') row.late++;
      else if (status === 'A') row.absent++;
      else if (status === 'E') row.excused++;
      else if (status === 'O') row.leave++;
      else if (status === 'S') row.strike++;
      row.total = row.present + row.late;
    });
  });
  return { records, summary };
}

function attendanceRatio(summary, timesOpen, isTeacher) {
  const attended = Number(summary && summary.total || 0);
  let denominator = Number(timesOpen || 0);

  // For teachers, approved Excused and On Leave days are not days they were
  // expected to attend, so remove them from the individual denominator.
  if (isTeacher && summary) {
    denominator -= Number(summary.excused || 0) + Number(summary.leave || 0);
    if(Number(summary.strike||0)>0){const policy=DB.get(KEYS.settings,{}).teacherStrikeRatioPolicy;if(!['include','exclude'].includes(policy))return null;if(policy==='exclude')denominator-=Number(summary.strike);}
  }

  return denominator > 0 ? Math.min(100, (attended / denominator) * 100) : null;
}


function averageAttendanceRatio(summary, timesOpen, isTeacher) {
  const ratios = Object.values(summary || {})
    .map(s => attendanceRatio(s, timesOpen, isTeacher))
    .filter(v => Number.isFinite(v));
  if (!ratios.length) return null;
  return ratios.reduce((sum, value) => sum + value, 0) / ratios.length;
}

function formatAttendanceRatio(value) {
  return Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
}


/* ---------- v38.7.1 Attendance Reports ---------- */
function attendanceOpenDates(term, year, throughDate) {
  const td = getTermDates(term, year);
  if (!td) return [];
  const start = parseDateOnly(td.start), end0 = parseDateOnly(td.end);
  if (!start || !end0 || start > end0) return [];
  let end = end0;
  if (throughDate) {
    const t = parseDateOnly(throughDate);
    if (t && t < end) end = t;
  } else {
    const today = parseDateOnly(attendanceDateToday());
    if (today && today < end && today >= start) end = today;
    if (today && today < start) return [];
  }
  const out = [];
  const exceptions = new Map(schoolCalendarRecordsForTerm(term, year).map(x => [x.date, String(x.record.type || '').toLowerCase()]));
  for (let d = new Date(start); d <= end; d = addDaysDateOnly(d, 1)) {
    if (!isWeekdayDate(d)) continue;
    const date = dateOnlyString(d);
    const type = exceptions.get(date);
    if (type === 'holiday' || type === 'midterm' || type === 'strike') continue;
    out.push(date);
  }
  return out;
}

function attendanceStatusLabel(status) {
  return ({P:'Present', L:'Late', A:'Absent', E:'Excused', O:'On Leave', S:'On Strike'})[String(status || '').toUpperCase()] || 'Not recorded';
}

function attendanceStatusCodeForStudent(classId, term, year, date, studentId) {
  const rec = DB.get(KEYS.attendance, {})[attendanceKey(classId, term, year, date)] || {};
  const entries = rec.entries || rec;
  return entries && entries[studentId] ? String(entries[studentId]).toUpperCase() : '';
}

function attendanceStatusCodeForTeacher(term, year, date, staffId) {
  const rec = DB.get(KEYS.teacherAttendance, {})[teacherAttendanceKey(term, year, date)] || {};
  const entries = rec.entries || rec;
  return entries && entries[staffId] ? String(entries[staffId]).toUpperCase() : '';
}

function attendanceReportDateDefault() {
  const settings = DB.get(KEYS.settings, {});
  return attendanceNearestOpenDate(settings.currentTerm, settings.currentYear, attendanceDateToday());
}

function attendanceReportPupilHistory(student, term, year) {
  const dates = attendanceOpenDates(term, year);
  const rows = [];
  dates.forEach(date => {
    const status = attendanceStatusCodeForStudent(student.classId, term, year, date, student.id);
    rows.push({ date, status, label: attendanceStatusLabel(status) });
  });
  return rows;
}

function attendanceReportTeacherHistory(staff, term, year) {
  const dates = attendanceOpenDates(term, year);
  return dates.map(date => {
    const status = attendanceStatusCodeForTeacher(term, year, date, staff.id);
    return { date, status, label: attendanceStatusLabel(status) };
  });
}

function attendanceReportPupilStats(student, term, year, timesOpen) {
  // Canonical pupil totals come from attendanceSummary(), the same source used
  // by the Students tab, Summary, Class Reports and Analytics. History is
  // retained only for the chronological streak calculation.
  const history = attendanceReportPupilHistory(student, term, year);
  const summaryMap = attendanceSummary(student.classId, term, year).summary || {};
  const sm = summaryMap[student.id] || { present: 0, late: 0, absent: 0, total: 0, recorded: 0 };
  const present = Number(sm.present || 0);
  const late = Number(sm.late || 0);
  const absent = Number(sm.absent || 0);
  const total = Number(sm.total || (present + late));
  const recorded = Number(sm.recorded || 0);
  const ratio = attendanceRatio({ present, late, total, absent }, timesOpen, false);
  let current = 0, longest = 0, run = 0;
  history.forEach(r => {
    if (r.status === 'A') {
      run++;
      longest = Math.max(longest, run);
    } else {
      run = 0;
    }
  });
  current = run;
  return { present, late, total, absent, recorded, ratio, currentAbsenceStreak: current, longestAbsenceStreak: longest, history };
}

function attendanceReportTeacherStats(staff, term, year, timesOpen) {
  // Use the same authoritative local summary used by the Teacher Attendance
  // tab. The previous report implementation rebuilt the totals from a
  // separate date-history path, which could disagree with the live teacher
  // attendance data after a save/sync. That is why the Teacher Attendance tab
  // could show Present/Late totals while the Reports tab showed zeros.
  const history = attendanceReportTeacherHistory(staff, term, year);
  const summaryMap = teacherAttendanceSummary(term, year).summary || {};
  const sm = summaryMap[staff.id] || {present:0, late:0, absent:0, excused:0, leave:0, strike:0, recorded:0};
  const present = Number(sm.present || 0);
  const late = Number(sm.late || 0);
  const absent = Number(sm.absent || 0);
  const excused = Number(sm.excused || 0);
  const leave = Number(sm.leave || 0);
  const strike = Number(sm.strike || 0);
  const total = present + late;
  const recorded = Number(sm.recorded || 0);
  const ratio = attendanceRatio({present, late, total, absent, excused, leave, strike}, timesOpen, true);

  // Streaks are still derived from the chronological history so they reflect
  // the actual dates on which the teacher was marked Absent.
  let current=0, longest=0, run=0;
  history.forEach(r => {
    if (r.status === 'A') {
      run++;
      longest = Math.max(longest, run);
    } else {
      run = 0;
    }
  });
  current = run;
  return {present, late, total, absent, excused, leave, strike, recorded, ratio,
          currentAbsenceStreak:current, longestAbsenceStreak:longest, history};
}

function attendanceReportClassRows(classId, term, year, timesOpen) {
  const students = DB.get(KEYS.students, []).filter(s => s.classId === classId);
  return students.map(st => ({ student:st, stats:attendanceReportPupilStats(st,term,year,timesOpen) }));
}

function attendanceReportTeacherRows(term, year, timesOpen) {
  return DB.get(KEYS.staff, []).filter(isTeacherStaffRecord).map(st => ({ staff:st, stats:attendanceReportTeacherStats(st,term,year,timesOpen) }));
}

function attendanceReportNonTeachingRows(term, year, timesOpen) {
  const summary = nonTeachingAttendanceSummary(term, year).summary;
  return DB.get(KEYS.staff, []).filter(isNonTeachingStaffRecord).map(st => {
    const stats = summary[st.id] || {present:0,late:0,total:0,absent:0,excused:0,leave:0};
    return {staff:st, stats:{...stats, ratio:attendanceRatio(stats,timesOpen,true)}};
  });
}

function attendanceReportDaily(date, term, year, classId, kind) {
  const dayType = attendanceDayType(term, year, date);
  if (dayType !== 'open') return { dayType, rows:[] };
  if (kind === 'teachers') {
    return { dayType, rows: DB.get(KEYS.staff,[]).filter(isTeacherStaffRecord).map(st=>({name:st.name,role:st.role||'Teacher',status:attendanceStatusCodeForTeacher(term,year,date,st.id),className:''})) };
  }
  const classes = classId ? getAccessibleClasses().filter(c=>c.id===classId) : getAccessibleClasses();
  const rows=[];
  classes.forEach(c=>DB.get(KEYS.students,[]).filter(s=>s.classId===c.id).forEach(st=>rows.push({name:st.name,className:c.name,status:attendanceStatusCodeForStudent(c.id,term,year,date,st.id)})));
  return {dayType,rows};
}

function attendanceReportEscapeLines(text) { return String(text||'').split(/\n/); }

function renderAttendanceReports() {
  const wrap=document.getElementById('attendanceReportsWrap');
  if(!wrap) return;
  const settings=DB.get(KEYS.settings,{});
  const term=String(settings.currentTerm||'Term 1');
  const year=String(settings.currentYear||'');
  const timesOpen=calculateTimesOpen(term,year);
  let mode=document.getElementById('attendanceReportType')?.value||'term';
  if (!isHeadTeacher() && (mode==='daily-teachers' || mode==='teacher')) mode='term';
  const savedClass=document.getElementById('attendanceReportClass')?.value||'';
  const savedPerson=document.getElementById('attendanceReportPerson')?.value||'';
  const savedDate=attendanceNearestOpenDate(term,year,document.getElementById('attendanceReportDate')?.value||attendanceReportDateDefault());
  let html=`<div class="attendance-report-builder"><div class="attendance-report-builder-head"><div><h3>Attendance Reports</h3><p class="hint">Generate daily, class, individual, teacher, or term attendance reports.</p></div><div class="attendance-report-actions"><button type="button" id="printAttendanceReportBtn" class="btn-primary">Print Report</button><button type="button" id="downloadAttendanceReportBtn" class="btn-primary">Download Report</button></div></div>`;
  html+=`<div class="attendance-report-controls"><label>Report Type<select id="attendanceReportType"><option value="term" ${mode==='term'?'selected':''}>Term Summary</option><option value="daily-students" ${mode==='daily-students'?'selected':''}>Daily Pupil Report</option>${isHeadTeacher()?`<option value="daily-teachers" ${mode==='daily-teachers'?'selected':''}>Daily Teacher Report</option>`:''}<option value="class" ${mode==='class'?'selected':''}>Class Attendance Report</option><option value="pupil" ${mode==='pupil'?'selected':''}>Individual Pupil Report</option>${isHeadTeacher()?`<option value="teacher" ${mode==='teacher'?'selected':''}>Individual Teacher Report</option>`:''}</select></label>`;
  if(mode.startsWith('daily')) html+=`<label>Date<input type="date" id="attendanceReportDate" value="${escapeHtml(savedDate)}"></label>`;
  if(['class','pupil'].includes(mode)) html+=`<label>Class<select id="attendanceReportClass"><option value="">Select Class</option>${getAccessibleClasses().map(c=>`<option value="${escapeHtml(c.id)}" ${savedClass===c.id?'selected':''}>${escapeHtml(c.name)}</option>`).join('')}</select></label>`;
  if(mode==='pupil') { const cls=savedClass?DB.get(KEYS.students,[]).filter(s=>s.classId===savedClass):getAccessibleStudents(); html+=`<label>Pupil<select id="attendanceReportPerson"><option value="">Select Pupil</option>${cls.map(s=>`<option value="${escapeHtml(s.id)}" ${savedPerson===s.id?'selected':''}>${escapeHtml(s.name)}</option>`).join('')}</select></label>`; }
  if(mode==='teacher') html+=`<label>Teacher<select id="attendanceReportPerson"><option value="">Select Teacher</option>${DB.get(KEYS.staff,[]).filter(isTeacherStaffRecord).map(s=>`<option value="${escapeHtml(s.id)}" ${savedPerson===s.id?'selected':''}>${escapeHtml(s.name)}</option>`).join('')}</select></label>`;
  if(mode==='daily-students') html+=`<label>Class<select id="attendanceReportClass"><option value="">All Classes</option>${getAccessibleClasses().map(c=>`<option value="${escapeHtml(c.id)}" ${savedClass===c.id?'selected':''}>${escapeHtml(c.name)}</option>`).join('')}</select></label>`;
  html+='</div>';

  if(mode==='term') {
    const students=attendanceReportOverallStudent(term,year,timesOpen), teachers=attendanceReportOverallTeacher(term,year,timesOpen);
    html+=`<div class="attendance-report-cards"><div><span>Times Open</span><strong>${timesOpen} days</strong></div><div><span>Holidays</span><strong>${schoolCalendarRecordsForTerm(term,year).filter(x=>String(x.record.type||'').toLowerCase()==='holiday').length}</strong></div><div><span>Midterm</span><strong>${schoolCalendarRecordsForTerm(term,year).filter(x=>String(x.record.type||'').toLowerCase()==='midterm').length}</strong></div><div><span>Strike Days</span><strong>${schoolCalendarRecordsForTerm(term,year).filter(x=>x.record.type==='strike').length}</strong></div><div><span>Pupils</span><strong>${students.pupils}</strong></div><div><span>Average Pupil Ratio</span><strong>${formatAttendanceRatio(students.averageRatio)}</strong></div>${isHeadTeacher()?`<div><span>Teachers</span><strong>${teachers.teachers}</strong></div><div><span>Average Teacher Ratio</span><strong>${formatAttendanceRatio(teachers.averageRatio)}</strong></div>`:''}</div>`;
    html+='<h4 class="attendance-report-section-title">Class Attendance</h4><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Class</th><th>Pupils</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Average Ratio</th></tr></thead><tbody>';
    getAccessibleClasses().forEach(c=>{const x=attendanceSummaryClassStats(c.id,term,year,timesOpen);html+=`<tr><td>${escapeHtml(c.name)}</td><td>${x.pupils}</td><td>${x.present}</td><td>${x.late}</td><td>${x.total}</td><td>${x.absent}</td><td>${formatAttendanceRatio(x.averageRatio)}</td></tr>`;});
    html+='</tbody></table></div>';
    if(isHeadTeacher()){html+='<h4 class="attendance-report-section-title">Teacher Attendance</h4><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Teacher</th><th>Role</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Excused</th><th>Leave</th><th>On Strike</th><th>Ratio</th></tr></thead><tbody>';attendanceReportTeacherRows(term,year,timesOpen).forEach(x=>html+=`<tr><td>${escapeHtml(x.staff.name)}</td><td>${escapeHtml(x.staff.role||'Teacher')}</td><td>${x.stats.present}</td><td>${x.stats.late}</td><td>${x.stats.total}</td><td>${x.stats.absent}</td><td>${x.stats.excused}</td><td>${x.stats.leave}</td><td>${x.stats.strike||0}</td><td>${formatAttendanceRatio(x.stats.ratio)}</td></tr>`);html+='</tbody></table></div>';
      html+='<h4 class="attendance-report-section-title">Support Staff Attendance</h4><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Staff member</th><th>Role</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Excused</th><th>Leave</th><th>Ratio</th></tr></thead><tbody>';attendanceReportNonTeachingRows(term,year,timesOpen).forEach(x=>html+=`<tr><td>${escapeHtml(x.staff.name||'Unnamed staff')}</td><td>${escapeHtml(x.staff.role||'Other')}</td><td>${x.stats.present}</td><td>${x.stats.late}</td><td>${x.stats.total}</td><td>${x.stats.absent}</td><td>${x.stats.excused}</td><td>${x.stats.leave}</td><td>${formatAttendanceRatio(x.stats.ratio)}</td></tr>`);html+='</tbody></table></div>';}
  } else if(mode==='daily-students' || mode==='daily-teachers') {
    const date=savedDate; const kind=mode==='daily-teachers'?'teachers':'students'; const data=date?attendanceReportDaily(date,term,year,savedClass,kind):{dayType:'outside',rows:[]}; const d=parseDateOnly(date); const day=d?d.toLocaleDateString(undefined,{weekday:'long',year:'numeric',month:'long',day:'numeric'}):date;
    html+=date?`<div class="attendance-report-note"><strong>${escapeHtml(day)}</strong> · ${escapeHtml(calendarLabel(data.dayType))}${data.dayType==='open'?'':' · Attendance is not recorded on this date.'}</div>`:'<p class="empty">No open school day is configured within this term.</p>';
    if(data.dayType==='open'){let p=0,l=0,a=0,e=0,o=0,strike=0,m=0;data.rows.forEach(r=>{if(r.status)m++;if(r.status==='P')p++;else if(r.status==='L')l++;else if(r.status==='A')a++;else if(r.status==='E')e++;else if(r.status==='O')o++;else if(r.status==='S')strike++;});html+=`<div class="attendance-report-cards"><div><span>Recorded</span><strong>${m} / ${data.rows.length}</strong></div><div><span>Present</span><strong>${p}</strong></div><div><span>Late</span><strong>${l}</strong></div><div><span>Absent</span><strong>${a}</strong></div>${kind==='teachers'?`<div><span>Excused</span><strong>${e}</strong></div><div><span>On Leave</span><strong>${o}</strong></div><div><span>On Strike</span><strong>${strike}</strong></div>`:''}</div>`;html+='<div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Name</th>'+ (kind==='students'?'<th>Class</th>':'<th>Role</th>') +'<th>Status</th></tr></thead><tbody>';data.rows.forEach(r=>html+=`<tr><td>${escapeHtml(r.name)}</td><td>${escapeHtml(kind==='students'?r.className:r.role)}</td><td>${escapeHtml(r.status?attendanceStatusLabel(r.status):'Not recorded')}</td></tr>`);html+='</tbody></table></div>';}
  } else if(mode==='class') {
    const cls=DB.get(KEYS.classes,[]).find(c=>c.id===savedClass); if(!cls) html+='<p class="empty">Select a class to generate the report.</p>'; else {const rows=attendanceReportClassRows(cls.id,term,year,timesOpen);const avg=rows.map(x=>x.stats.ratio).filter(Number.isFinite);const ar=avg.length?avg.reduce((a,b)=>a+b,0)/avg.length:null;html+=`<div class="attendance-report-cards"><div><span>Class</span><strong>${escapeHtml(cls.name)}</strong></div><div><span>Pupils</span><strong>${rows.length}</strong></div><div><span>Times Open</span><strong>${timesOpen}</strong></div><div><span>Average Ratio</span><strong>${formatAttendanceRatio(ar)}</strong></div></div><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Pupil</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Ratio</th><th>Current Streak</th><th>Longest Streak</th></tr></thead><tbody>`;rows.forEach(x=>html+=`<tr><td>${escapeHtml(x.student.name)}</td><td>${x.stats.present}</td><td>${x.stats.late}</td><td>${x.stats.total}</td><td>${x.stats.absent}</td><td>${formatAttendanceRatio(x.stats.ratio)}</td><td>${x.stats.currentAbsenceStreak}</td><td>${x.stats.longestAbsenceStreak}</td></tr>`);html+='</tbody></table></div>';}
  } else if(mode==='pupil') {
    const st=DB.get(KEYS.students,[]).find(s=>s.id===savedPerson && canAccessClass(s.classId)); if(!st) html+='<p class="empty">Select a class and pupil to generate the report.</p>'; else {const cls=DB.get(KEYS.classes,[]).find(c=>c.id===st.classId);const x=attendanceReportPupilStats(st,term,year,timesOpen);html+=`<div class="attendance-report-cards"><div><span>Pupil</span><strong>${escapeHtml(st.name)}</strong></div><div><span>Class</span><strong>${escapeHtml(cls?cls.name:'')}</strong></div><div><span>Times Open</span><strong>${timesOpen}</strong></div><div><span>Present</span><strong>${x.present}</strong></div><div><span>Late</span><strong>${x.late}</strong></div><div><span>Absent</span><strong>${x.absent}</strong></div><div><span>Attendance Ratio</span><strong>${formatAttendanceRatio(x.ratio)}</strong></div><div><span>Current Absence Streak</span><strong>${x.currentAbsenceStreak}</strong></div><div><span>Longest Absence Streak</span><strong>${x.longestAbsenceStreak}</strong></div></div><h4 class="attendance-report-section-title">Attendance History</h4><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Date</th><th>Day</th><th>Status</th></tr></thead><tbody>`;x.history.forEach(r=>{const d=parseDateOnly(r.date);html+=`<tr><td>${escapeHtml(r.date)}</td><td>${d?escapeHtml(d.toLocaleDateString(undefined,{weekday:'short'})):''}</td><td>${escapeHtml(r.label)}</td></tr>`;});html+='</tbody></table></div>';}
  } else if(mode==='teacher') {
    const st=DB.get(KEYS.staff,[]).find(s=>s.id===savedPerson && isTeacherStaffRecord(s)); if(!st) html+='<p class="empty">Select a teacher to generate the report.</p>'; else {const x=attendanceReportTeacherStats(st,term,year,timesOpen);html+=`<div class="attendance-report-cards"><div><span>Teacher</span><strong>${escapeHtml(st.name)}</strong></div><div><span>Role</span><strong>${escapeHtml(st.role||'Teacher')}</strong></div><div><span>Times Open</span><strong>${timesOpen}</strong></div><div><span>Present</span><strong>${x.present}</strong></div><div><span>Late</span><strong>${x.late}</strong></div><div><span>Absent</span><strong>${x.absent}</strong></div><div><span>Excused</span><strong>${x.excused}</strong></div><div><span>On Leave</span><strong>${x.leave}</strong></div><div><span>On Strike</span><strong>${x.strike||0}</strong></div><div><span>Attendance Ratio</span><strong>${formatAttendanceRatio(x.ratio)}</strong></div><div><span>Current Absence Streak</span><strong>${x.currentAbsenceStreak}</strong></div><div><span>Longest Absence Streak</span><strong>${x.longestAbsenceStreak}</strong></div></div><h4 class="attendance-report-section-title">Attendance History</h4><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Date</th><th>Day</th><th>Status</th></tr></thead><tbody>`;x.history.forEach(r=>{const d=parseDateOnly(r.date);html+=`<tr><td>${escapeHtml(r.date)}</td><td>${d?escapeHtml(d.toLocaleDateString(undefined,{weekday:'short'})):''}</td><td>${escapeHtml(r.label)}</td></tr>`;});html+='</tbody></table></div>';}
  }
  html+=`<p class="attendance-report-note">Attendance ratios use Times Open. Present and Late count as attendance. Holidays, Midterm, Strike and weekends are excluded from Times Open. Unrecorded attendance is shown as Not recorded and is not counted as Present or Absent.</p></div>`;
  wrap.innerHTML=html;
  const type=document.getElementById('attendanceReportType'); if(type)type.addEventListener('change',renderAttendanceReports);
  const cls=document.getElementById('attendanceReportClass'); if(cls)cls.addEventListener('change',()=>{ if(mode==='pupil') { renderAttendanceReports(); } else renderAttendanceReports(); });
  const person=document.getElementById('attendanceReportPerson'); if(person)person.addEventListener('change',renderAttendanceReports);
  const date=document.getElementById('attendanceReportDate'); if(date)installAttendanceDateNavigator('attendanceReportDate',renderAttendanceReports);
  const pb=document.getElementById('printAttendanceReportBtn');if(pb)pb.addEventListener('click',printAttendanceReport);
  const db=document.getElementById('downloadAttendanceReportBtn');if(db)db.addEventListener('click',downloadAttendanceReportPdf);
}

function attendanceReportCurrentSelection() {
  const settings=DB.get(KEYS.settings,{}); const term=String(settings.currentTerm||'Term 1'); const year=String(settings.currentYear||'');
  return {settings,term,year,type:document.getElementById('attendanceReportType')?.value||'term',classId:document.getElementById('attendanceReportClass')?.value||'',personId:document.getElementById('attendanceReportPerson')?.value||'',date:document.getElementById('attendanceReportDate')?.value||attendanceReportDateDefault()};
}

function attendanceReportTitle(sel) {
  const names={term:'Term Attendance Summary', 'daily-students':'Daily Pupil Attendance Report','daily-teachers':'Daily Teacher Attendance Report',class:'Class Attendance Report',pupil:'Individual Pupil Attendance Report',teacher:'Individual Teacher Attendance Report'};
  return names[sel.type] || 'Attendance Report';
}

function buildAttendanceReportPrintHost() {
  const host=document.createElement('div'); host.className='attendance-print-host';
  const wrap=document.getElementById('attendanceReportsWrap');
  host.innerHTML=`<div class="attendance-print-report"><div class="attendance-report-heading"><h2>${escapeHtml(DB.get(KEYS.settings,{}).schoolName||'School')}</h2><h3>${escapeHtml(attendanceReportTitle(attendanceReportCurrentSelection()))}</h3><p>${escapeHtml(DB.get(KEYS.settings,{}).currentTerm||'')} ${escapeHtml(DB.get(KEYS.settings,{}).currentYear||'')}</p></div>${wrap?wrap.innerHTML:''}</div>`;
  const actions=host.querySelector('.attendance-report-actions'); if(actions)actions.remove();
  const controls=host.querySelector('.attendance-report-controls'); if(controls)controls.remove();
  host.querySelectorAll('button').forEach(b=>b.remove());
  document.body.appendChild(host); return host;
}

function printAttendanceHost(host, onError = 'Unable to open the print dialog. Please try again.') {
  if (typeof printAttendanceHost.activeCleanup === 'function') printAttendanceHost.activeCleanup();
  document.body.classList.add('attendance-print-mode');
  let finished = false;
  let fallback;
  const cleanup = () => {
    if (finished) return;
    finished = true;
    clearTimeout(fallback);
    document.body.classList.remove('attendance-print-mode');
    host.remove();
    window.removeEventListener('afterprint', cleanup);
    if (printAttendanceHost.activeCleanup === cleanup) printAttendanceHost.activeCleanup = null;
  };
  printAttendanceHost.activeCleanup = cleanup;
  fallback = setTimeout(cleanup, 600000);
  // Samsung Internet may signal afterprint before capturing the print view.
  if (!/SamsungBrowser/i.test(typeof navigator === 'undefined' ? '' : navigator.userAgent || ''))
    window.addEventListener('afterprint', cleanup, { once: true });
  try { window.print(); }
  catch (error) { cleanup(); alert(onError); }
}
window.SchoolHubPrintAttendanceHost = printAttendanceHost;

function printAttendanceReport(){
  printAttendanceHost(buildAttendanceReportPrintHost());
}

async function downloadAttendanceReportPdf(){
  const button = document.getElementById('downloadAttendanceReportBtn');
  const sel = attendanceReportCurrentSelection();
  const safeTitle = attendanceReportTitle(sel).replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '');
  const safePeriod = `${sel.term}_${sel.year}`.replace(/[^a-z0-9_]+/gi, '_').replace(/^_+|_+$/g, '');
  return downloadAttendancePrintLayoutPdf({
    button,
    buildHost: buildAttendanceReportPrintHost,
    filename: `${safeTitle || 'Attendance_Report'}_${safePeriod || 'Report'}.pdf`
  });
}


async function renderAttendanceView() {
  const host = document.getElementById('view-attendance');
  // Show role-eligible tabs before the billing request so the mobile grid does
  // not gain two buttons and reflow after the rest of Attendance has painted.
  const earlyStaffAccess = canMarkStaffAttendance();
  document.getElementById('attendanceTeacherOption')?.classList.toggle('hidden', !earlyStaffAccess);
  document.getElementById('attendanceNonTeachingOption')?.classList.toggle('hidden', !earlyStaffAccess);
  if (host && hasSchoolBillingAccount() && !reportBillingIsFree()) {
    let notice = document.getElementById('attendancePlanNotice');
    if (!notice) { notice = document.createElement('div'); notice.id = 'attendancePlanNotice'; notice.className = 'billing-note'; host.prepend(notice); }
    notice.textContent = 'Checking school attendance access…';
    const school = currentSchoolId;
    const uid = currentUid;
    Array.from(host.children).forEach(child => { if (child !== notice) child.inert = true; });
    await refreshBillingAccount(true);
    if (school !== currentSchoolId || uid !== currentUid) return;
    const allowed = hasSchoolAttendanceAccess();
    Array.from(host.children).forEach(child => { if (child !== notice) child.inert = !allowed; });
    notice.innerHTML = allowed ? '<span>School attendance access active for this term.</span>' : '<span>Pay as you go attendance costs GH₵50 per school term. An active School Licence includes attendance. '+(isBillingTestMode()?'Test mode: no real money is charged.':'Submit payment in Billing & Credits; owner approval is required.')+'</span>';
    if (!allowed && isHeadTeacher()) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'btn-primary'; button.textContent = 'View school plans'; button.onclick = () => showView('billing'); notice.append(button);
    }
  } else if (host) {
    Array.from(host.children).forEach(child => { child.inert = false; });
    document.getElementById('attendancePlanNotice')?.remove();
  }
  installAttendanceDateNavigator();
  const studentOption = document.getElementById('attendanceStudentOption');
  const teacherOption = document.getElementById('attendanceTeacherOption');
  const nonTeachingOption = document.getElementById('attendanceNonTeachingOption');
  const calendarOption = document.getElementById('attendanceCalendarOption');
  const summaryOption = document.getElementById('attendanceSummaryOption');
  const analysisOption = document.getElementById('attendanceAnalysisOption');
  const reportsOption = document.getElementById('attendanceReportsOption');
  if (!studentOption || !teacherOption || !nonTeachingOption || !calendarOption || !summaryOption || !analysisOption || !reportsOption) return;
  teacherOption.classList.toggle('hidden', !canMarkStaffAttendance());
  nonTeachingOption.classList.toggle('hidden', !canMarkStaffAttendance());
  reportsOption.classList.toggle('hidden', false);
  const active = document.querySelector('#attendanceModeBar .attendance-mode.active');
  const mode = (active && active.dataset.mode) || 'students';
  if (['teachers','non-teaching'].includes(mode) && !canMarkStaffAttendance()) return setAttendanceMode('students');
  setAttendanceMode(mode);
}

function setAttendanceMode(mode) {
  if (['teachers','non-teaching'].includes(mode) && !canMarkStaffAttendance()) mode = 'students';
  saveAttendanceTabState(mode);
  document.querySelectorAll('#attendanceModeBar .attendance-mode').forEach(btn => btn.classList.toggle('active', btn.dataset.mode === mode));
  const studentPanel = document.getElementById('studentAttendancePanel');
  const teacherPanel = document.getElementById('teacherAttendancePanel');
  const nonTeachingPanel = document.getElementById('nonTeachingAttendancePanel');
  const calendarPanel = document.getElementById('schoolCalendarPanel');
  const summaryPanel = document.getElementById('attendanceSummaryPanel');
  const followUpPanel = document.getElementById('attendanceFollowUpPanel');
  const analysisPanel = document.getElementById('attendanceAnalysisPanel');
  const reportsPanel = document.getElementById('attendanceReportsPanel');
  if (studentPanel) studentPanel.classList.toggle('hidden', mode !== 'students');
  if (teacherPanel) teacherPanel.classList.toggle('hidden', mode !== 'teachers');
  if (nonTeachingPanel) nonTeachingPanel.classList.toggle('hidden', mode !== 'non-teaching');
  if (calendarPanel) calendarPanel.classList.toggle('hidden', mode !== 'calendar');
  if (summaryPanel) summaryPanel.classList.toggle('hidden', mode !== 'summary');
  if (followUpPanel) followUpPanel.classList.toggle('hidden', mode !== 'follow-up');
  if (analysisPanel) analysisPanel.classList.toggle('hidden', mode !== 'analysis');
  if (reportsPanel) reportsPanel.classList.toggle('hidden', mode !== 'reports');
  if (mode === 'students') renderAttendanceClassSelect();
  else if (mode === 'teachers') renderTeacherAttendanceForm();
  else if (mode === 'non-teaching') renderNonTeachingAttendanceForm();
  else if (mode === 'calendar') renderSchoolCalendar();
  else if (mode === 'summary') renderAttendanceSummary();
  else if (mode === 'follow-up') window.renderAbsenceFollowUps?.();
  else if (mode === 'analysis') renderAttendanceAnalysis();
  else renderAttendanceReports();
}

function renderAttendanceClassSelect() {
  const sel = document.getElementById('attendanceClassSelect');
  if (!sel) return;
  fillClassSelect(sel);
  renderAttendanceForm();
}

function dailyAttendanceCounts(statuses) {
  const counts = { presentLate:0, absent:0 };
  for (const value of statuses) {
    const status = String(value || '').trim().toUpperCase();
    if (status === 'P' || status === 'L') counts.presentLate++;
    else if (status === 'A') counts.absent++;
  }
  return counts;
}

function refreshAttendanceDailyPills(wrap) {
  if (!wrap) return;
  const statuses = Array.from(wrap.querySelectorAll('.attendance-status, .teacher-attendance-status, .non-teaching-attendance-status'), select => select.value);
  const counts = dailyAttendanceCounts(statuses);
  const present = wrap.querySelector('[data-daily-present-late]'), absent = wrap.querySelector('[data-daily-absent]');
  if (present) present.textContent = String(counts.presentLate);
  if (absent) absent.textContent = String(counts.absent);
}

function installAttendanceDailyPills(wrap) {
  if (!wrap) return;
  if (!wrap.dataset.attendanceDailyBound) {
    wrap.addEventListener('change', event => {
      if (event.target.matches('.attendance-status, .teacher-attendance-status, .non-teaching-attendance-status')) refreshAttendanceDailyPills(wrap);
    });
    wrap.addEventListener('click', event => {
      if (event.target.closest('.attendance-toolbar button')) refreshAttendanceDailyPills(wrap);
    });
    wrap.dataset.attendanceDailyBound = '1';
  }
  refreshAttendanceDailyPills(wrap);
}

function attendanceSummaryHeader(label, timesOpen, averageRatio) {
  return `<div class="attendance-summary-pills"><div class="attendance-summary-pill"><span>Times Open</span><strong>${timesOpen || 0} day${timesOpen === 1 ? '' : 's'}</strong></div><div class="attendance-summary-pill"><span>${label}</span><strong>${formatAttendanceRatio(averageRatio)}</strong></div><div class="attendance-summary-pill attendance-daily-pill"><span>Present + Late (day)</span><strong data-daily-present-late aria-live="polite">0</strong></div><div class="attendance-summary-pill attendance-daily-pill"><span>Absent (day)</span><strong data-daily-absent aria-live="polite">0</strong></div></div>`;
}

function attendanceMarkCorrections(previous, next) {
  const oldEntries=previous?.entries || previous || {};
  return Object.keys(oldEntries).filter(id => {
    if (['classId','term','year','date','register','updatedAt'].includes(id)) return false;
    const oldMark=String(oldEntries[id] || '').trim();
    return oldMark && oldMark!==String(next[id] || '').trim();
  });
}

function prepareAttendanceCorrection(rawKey, key, prior, next, inputId) {
  if (!attendanceMarkCorrections(prior,next).length) return true;
  const reason=String(document.getElementById(inputId)?.value || '').trim();
  if (reason.length<3 || reason.length>500) {
    alert('Enter a reason of 3 to 500 characters for changing saved attendance marks.');
    document.getElementById(inputId)?.focus();
    return false;
  }
  setAttendanceCorrectionReason(rawKey,key,reason);
  return true;
}

function refreshAttendanceSaveState(teacher = false) {
  const nonTeaching = teacher === 'nonTeaching', staff = teacher === true || nonTeaching;
  const wrap = document.getElementById(nonTeaching ? 'nonTeachingAttendanceFormWrap' : staff ? 'teacherAttendanceFormWrap' : 'attendanceFormWrap');
  const button = document.getElementById(nonTeaching ? 'saveNonTeachingAttendanceBtn' : staff ? 'saveTeacherAttendanceBtn' : 'saveAttendanceBtn');
  const hint = document.getElementById(nonTeaching ? 'nonTeachingAttendanceSaveHint' : staff ? 'teacherAttendanceSaveHint' : 'attendanceSaveHint');
  if (!wrap || !button || !hint) return;
  const selects = [...wrap.querySelectorAll(nonTeaching ? '.non-teaching-attendance-status' : staff ? '.teacher-attendance-status' : '.attendance-status')];
  if (!selects.length) { button.disabled = true; hint.hidden = true; return; }
  const settings = DB.get(KEYS.settings, {});
  const date = document.getElementById(nonTeaching ? 'nonTeachingAttendanceDate' : staff ? 'teacherAttendanceDate' : 'attendanceDate').value;
  const key = nonTeaching ? nonTeachingAttendanceKey(settings.currentTerm, settings.currentYear, date) : staff ? teacherAttendanceKey(settings.currentTerm, settings.currentYear, date)
    : attendanceKey(document.getElementById('attendanceClassSelect').value, settings.currentTerm, settings.currentYear, date);
  const prior = attendanceRecordHasMarks(DB.get(staff ? KEYS.teacherAttendance : KEYS.attendance, {})[key], staff);
  const marked = selects.filter(select => select.value).length;
  const previous=DB.get(staff ? KEYS.teacherAttendance : KEYS.attendance, {})[key] || {};
  const next=Object.fromEntries(selects.filter(select=>select.value).map(select=>[select.dataset[staff?'staff':'student'],select.value]));
  const corrections=attendanceMarkCorrections(previous,next);
  const prefix=nonTeaching?'nonTeaching':staff?'teacher':'student';
  const box=document.getElementById(prefix+'AttendanceCorrectionBox');
  if(box){box.classList.toggle('hidden',!corrections.length);const count=document.getElementById(prefix+'AttendanceCorrectionCount');if(count)count.textContent=`(${corrections.length} mark${corrections.length===1?'':'s'})`;}
  button.disabled = !marked && !prior;
  const label = nonTeaching ? 'Support Staff' : staff ? 'Teacher' : 'Student';
  button.textContent = !marked && prior ? `Clear Saved ${label} Attendance` : `Save ${label} Attendance`;
  hint.hidden = false;
  hint.textContent = marked ? `${marked} of ${selects.length} ${nonTeaching ? 'Support Staff members' : staff ? 'teachers' : 'students'} marked. Unmarked people will not count for this date.`
    : prior ? 'All marks are cleared in this draft. Choose Clear to remove the saved attendance for this date.'
      : `Mark at least one ${nonTeaching ? 'Support Staff member' : staff ? 'teacher' : 'student'} before saving this date.`;
}

function bindAttendanceSaveState(wrap, teacher = false) {
  if (wrap.dataset.attendanceSaveBound) return;
  wrap.addEventListener('change', event => {
    if (event.target.matches(teacher === 'nonTeaching' ? '.non-teaching-attendance-status' : teacher ? '.teacher-attendance-status' : '.attendance-status')) refreshAttendanceSaveState(teacher);
  });
  wrap.addEventListener('click', event => {
    if (event.target.closest('.attendance-toolbar button')) refreshAttendanceSaveState(teacher);
  });
  wrap.dataset.attendanceSaveBound = '1';
}

function renderAttendanceForm() {
  const wrap = document.getElementById('attendanceFormWrap');
  const saveBtn = document.getElementById('saveAttendanceBtn');
  if (!wrap) return;
  document.getElementById('attendanceSaveHint').hidden = true;
  saveBtn.textContent = 'Save Student Attendance';
  const classId = document.getElementById('attendanceClassSelect').value;
  if (classId && !canAccessClass(classId)) { wrap.innerHTML = '<p class="empty">You do not have access to this class.</p>'; if (saveBtn) saveBtn.disabled = true; return; }
  if (!classId) { wrap.innerHTML = '<p class="empty">Add a class first.</p>'; if (saveBtn) saveBtn.disabled = true; return; }
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) { wrap.innerHTML = '<p class="empty">' + (isTeacher() ? 'Your school term and academic year are not available. Retry Sync Center; if they remain missing, ask your Head Teacher to save them in Setup.' : 'Set the current Term and Academic Year in Setup first.') + '</p>'; if (saveBtn) saveBtn.disabled = true; return; }
  const date = updateAttendanceDateNavigator('attendanceDate');
  if (!date) { wrap.innerHTML = '<p class="empty">No open school day is configured within this term. Check the term dates and school calendar in Setup.</p>'; saveBtn.disabled = true; return; }
  const dayType = attendanceDayType(settings.currentTerm, settings.currentYear, date);
  const timesOpen = calculateTimesOpen(settings.currentTerm, settings.currentYear);
  const students = getAccessibleStudents().filter(s => s.classId === classId);
  if (!students.length) { wrap.innerHTML = '<p class="empty">No students in this class.</p>'; if (saveBtn) saveBtn.disabled = true; return; }
  if (dayType !== 'open') {
    const rec = calendarRecord(settings.currentTerm, settings.currentYear, date) || {};
    wrap.innerHTML = `<div class="attendance-non-school-day"><strong>${calendarLabel(dayType)}</strong><span>${escapeHtml(rec.note || 'No attendance is recorded for this date.')}</span></div>`;
    if (saveBtn) saveBtn.disabled = true;
    return;
  }
  if (saveBtn) saveBtn.disabled = false;
  const key = attendanceKey(classId, settings.currentTerm, settings.currentYear, date);
  const all = DB.get(KEYS.attendance, {});
  const record = all[key] || {};
  const entries = record.entries || record;
  const summary = attendanceSummary(classId, settings.currentTerm, settings.currentYear).summary;
  const averageRatio = averageAttendanceRatio(summary, timesOpen);

  let html = attendanceSummaryHeader('Average Pupil Attendance Ratio', timesOpen, averageRatio);
  html += `<div class="attendance-toolbar"><button type="button" id="attendanceAllPresent" class="btn-text">Mark All Present</button><button type="button" id="attendanceAllAbsent" class="btn-text">Mark All Absent</button><button type="button" id="attendanceUnmarkAll" class="btn-text">Unmark All</button></div>`;
  html += '<div class="table-scroll"><table class="grades-table attendance-table"><thead><tr><th class="name-col">Student</th><th>Status</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Attendance Ratio</th></tr></thead><tbody>';
  students.forEach(st => {
    const status = String(entries[st.id] || '').toUpperCase();
    const sm = summary[st.id] || { present: 0, absent: 0, late: 0, total: 0 };
    html += `<tr><td class="name-col">${escapeHtml(st.name)}</td><td><select class="attendance-status" data-student="${st.id}">
      <option value="" ${!status ? 'selected' : ''}>— Not marked —</option>
      <option value="P" ${status === 'P' ? 'selected' : ''}>Present</option>
      <option value="A" ${status === 'A' ? 'selected' : ''}>Absent</option>
      <option value="L" ${status === 'L' ? 'selected' : ''}>Late</option>
    </select></td><td>${sm.present}</td><td>${sm.late}</td><td><strong>${sm.total}</strong></td><td>${sm.absent}</td><td><strong>${formatAttendanceRatio(attendanceRatio(sm, timesOpen))}</strong></td></tr>`;
  });
  html += '</tbody></table></div>';
  html += `<p class="hint">${attendanceRecordsForTerm(classId, settings.currentTerm, settings.currentYear).filter(r => attendanceDayType(settings.currentTerm, settings.currentYear, r.date) === 'open').length} open-school attendance day(s) recorded for ${escapeHtml(settings.currentTerm)} ${escapeHtml(settings.currentYear)}. Times Open is ${timesOpen || 0} day(s), excluding weekends, holidays, midterm and strike days.</p>`;
  wrap.innerHTML = html;
  installAttendanceDailyPills(wrap);
  document.getElementById('attendanceAllPresent').addEventListener('click', () => wrap.querySelectorAll('.attendance-status').forEach(s => s.value = 'P'));
  document.getElementById('attendanceAllAbsent').addEventListener('click', () => wrap.querySelectorAll('.attendance-status').forEach(s => s.value = 'A'));
  document.getElementById('attendanceUnmarkAll').addEventListener('click', () => wrap.querySelectorAll('.attendance-status').forEach(s => s.value = ''));
  bindAttendanceSaveState(wrap);
  refreshAttendanceSaveState();
  if (typeof captureLiveAttendanceBaseline === 'function') captureLiveAttendanceBaseline();
}

function refreshLiveAttendanceTotals() {
  const classId = document.getElementById('attendanceClassSelect').value, settings = DB.get(KEYS.settings, {});
  const summary = attendanceSummary(classId, settings.currentTerm, settings.currentYear).summary;
  const timesOpen = calculateTimesOpen(settings.currentTerm, settings.currentYear);
  document.querySelectorAll('#attendanceFormWrap .attendance-status').forEach(select => {
    const cells = select.closest('tr')?.cells, sm = summary[select.dataset.student] || {present:0,late:0,total:0,absent:0};
    if (!cells || cells.length < 7) return;
    [sm.present, sm.late, sm.total, sm.absent, formatAttendanceRatio(attendanceRatio(sm,timesOpen))].forEach((value,index) => {
      const cell=cells[index+2], target=cell.querySelector('strong') || cell;
      if (target.textContent !== String(value)) target.textContent=String(value);
    });
  });
  refreshAttendanceDailyPills(document.getElementById('attendanceFormWrap'));
}


function renderTeacherAttendanceForm() {
  const wrap = document.getElementById('teacherAttendanceFormWrap');
  const saveBtn = document.getElementById('saveTeacherAttendanceBtn');
  if (!wrap) return;
  document.getElementById('teacherAttendanceSaveHint').hidden = true;
  saveBtn.textContent = 'Save Teacher Attendance';
  if (!canMarkStaffAttendance()) { wrap.innerHTML = '<p class="empty">Ask the Head Teacher for staff attendance access.</p>'; if (saveBtn) saveBtn.disabled = true; return; }
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) { wrap.innerHTML = '<p class="empty">' + (isTeacher() ? 'Your school term and academic year are not available. Retry Sync Center; if they remain missing, ask your Head Teacher to save them in Setup.' : 'Set the current Term and Academic Year in Setup first.') + '</p>'; if (saveBtn) saveBtn.disabled = true; return; }
  const date = updateAttendanceDateNavigator('teacherAttendanceDate');
  if (!date) { wrap.innerHTML = '<p class="empty">No open school day is configured within this term. Check the term dates and school calendar in Setup.</p>'; saveBtn.disabled = true; return; }
  const dayType = attendanceDayType(settings.currentTerm, settings.currentYear, date);
  const timesOpen = calculateTimesOpen(settings.currentTerm, settings.currentYear);
  const teachers = DB.get(KEYS.staff, []).filter(isTeacherStaffRecord);
  if (!teachers.length) { wrap.innerHTML = '<p class="empty">No teachers have been added to Staff yet.</p>'; if (saveBtn) saveBtn.disabled = true; return; }
  if (dayType !== 'open') {
    const rec = calendarRecord(settings.currentTerm, settings.currentYear, date) || {};
    wrap.innerHTML = `<div class="attendance-non-school-day"><strong>${calendarLabel(dayType)}</strong><span>${escapeHtml(rec.note || 'No teacher attendance is recorded for this date.')}</span></div>`;
    if (saveBtn) saveBtn.disabled = true;
    return;
  }
  if (saveBtn) saveBtn.disabled = false;
  const key = teacherAttendanceKey(settings.currentTerm, settings.currentYear, date);
  const record = DB.get(KEYS.teacherAttendance, {})[key] || {};
  const entries = record.entries || record;
  const summary = teacherAttendanceSummary(settings.currentTerm, settings.currentYear).summary;
  const averageRatio = averageAttendanceRatio(summary, timesOpen, true);
  let html = attendanceSummaryHeader('Average Teacher Attendance Ratio', timesOpen, averageRatio);
  html += `<p class="hint">On Strike is reported separately from Absent. The Head Teacher sets how it affects the attendance ratio.</p>${isHeadTeacher()?`<label>Individual On Strike days: attendance ratio<select id="teacherStrikePolicy"><option value="">Choose before recording On Strike</option><option value="include" ${settings.teacherStrikeRatioPolicy==='include'?'selected':''}>Include in expected attendance days</option><option value="exclude" ${settings.teacherStrikeRatioPolicy==='exclude'?'selected':''}>Exclude from expected attendance days</option></select></label><button type="button" id="saveTeacherStrikePolicy">Save strike ratio policy</button>`:''}`;
  html += `<div class="attendance-toolbar"><button type="button" id="teacherAttendanceAllPresent" class="btn-text">Mark All Present</button><button type="button" id="teacherAttendanceAllAbsent" class="btn-text">Mark All Absent</button><button type="button" id="teacherAttendanceUnmarkAll" class="btn-text">Unmark All</button></div>`;
  html += '<div class="table-scroll"><table class="grades-table attendance-table"><thead><tr><th class="name-col">Teacher</th><th>Status</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Excused</th><th>Leave</th><th>On Strike</th><th>Attendance Ratio</th></tr></thead><tbody>';
  teachers.forEach(st => {
    const status = String(entries[st.id] || '').toUpperCase();
    const sm = summary[st.id] || { present: 0, absent: 0, late: 0, total: 0, excused: 0, leave: 0, strike: 0 };
    html += `<tr><td class="name-col">${escapeHtml(st.name)}</td><td><select class="teacher-attendance-status" data-staff="${st.id}">
      <option value="" ${!status ? 'selected' : ''}>— Not marked —</option>
      <option value="P" ${status === 'P' ? 'selected' : ''}>Present</option>
      <option value="A" ${status === 'A' ? 'selected' : ''}>Absent</option>
      <option value="L" ${status === 'L' ? 'selected' : ''}>Late</option>
      <option value="E" ${status === 'E' ? 'selected' : ''}>Excused</option>
      <option value="O" ${status === 'O' ? 'selected' : ''}>On Leave</option><option value="S" ${status === 'S' ? 'selected' : ''}>On Strike</option>
    </select></td><td>${sm.present}</td><td>${sm.late}</td><td><strong>${sm.total}</strong></td><td>${sm.absent}</td><td>${sm.excused}</td><td>${sm.leave}</td><td>${sm.strike||0}</td><td><strong>${formatAttendanceRatio(attendanceRatio(sm, timesOpen, true))}</strong></td></tr>`;
  });
  html += '</tbody></table></div>';
  html += `<p class="hint">${teacherAttendanceRecordsForTerm(settings.currentTerm, settings.currentYear).filter(r => attendanceDayType(settings.currentTerm, settings.currentYear, r.date) === 'open').length} open-school teacher attendance day(s) recorded for ${escapeHtml(settings.currentTerm)} ${escapeHtml(settings.currentYear)}. Times Open is ${timesOpen || 0} day(s), excluding weekends, holidays, midterm and strike days.</p>`;
  wrap.innerHTML = html;
  installAttendanceDailyPills(wrap);
  if(isHeadTeacher())document.getElementById('saveTeacherStrikePolicy').onclick=()=>{if(!requireHeadTeacher('change the strike ratio policy'))return;const policy=document.getElementById('teacherStrikePolicy').value;if(!policy){alert('Choose how On Strike days affect the attendance ratio.');return;}const settings=DB.get(KEYS.settings,{});settings.teacherStrikeRatioPolicy=policy;DB.set(KEYS.settings,settings);renderTeacherAttendanceForm();};
  document.getElementById('teacherAttendanceAllPresent').addEventListener('click', () => wrap.querySelectorAll('.teacher-attendance-status').forEach(s => s.value = 'P'));
  document.getElementById('teacherAttendanceAllAbsent').addEventListener('click', () => wrap.querySelectorAll('.teacher-attendance-status').forEach(s => s.value = 'A'));
  document.getElementById('teacherAttendanceUnmarkAll').addEventListener('click', () => wrap.querySelectorAll('.teacher-attendance-status').forEach(s => s.value = ''));
  bindAttendanceSaveState(wrap, true);
  refreshAttendanceSaveState(true);
}

function renderNonTeachingAttendanceForm() {
  const wrap = document.getElementById('nonTeachingAttendanceFormWrap');
  const saveBtn = document.getElementById('saveNonTeachingAttendanceBtn');
  const hint = document.getElementById('nonTeachingAttendanceSaveHint');
  if (!wrap || !saveBtn || !hint) return;
  hint.hidden = true;
  if (!canMarkStaffAttendance()) { wrap.innerHTML = '<p class="empty">Ask the Head Teacher for staff attendance access.</p>'; saveBtn.disabled = true; return; }
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) { wrap.innerHTML = '<p class="empty">Set the current Term and Academic Year in Setup first.</p>'; saveBtn.disabled = true; return; }
  const input = document.getElementById('nonTeachingAttendanceDate');
  const date = updateAttendanceDateNavigator('nonTeachingAttendanceDate');
  if (!date) { wrap.innerHTML = '<p class="empty">No open school day is configured within this term. Check the term dates and school calendar in Setup.</p>'; saveBtn.disabled = true; return; }
  const staff = DB.get(KEYS.staff, []).filter(isNonTeachingStaffRecord);
  if (!staff.length) { wrap.innerHTML = '<p class="empty">No Support Staff members have been added. Add a person in Staff and choose a support role such as Cashier, Cleaner or Other.</p>'; saveBtn.disabled = true; return; }
  const dayType = attendanceDayType(settings.currentTerm, settings.currentYear, date);
  if (dayType !== 'open') {
    const rec = calendarRecord(settings.currentTerm, settings.currentYear, date) || {};
    wrap.innerHTML = `<div class="attendance-non-school-day"><strong>${calendarLabel(dayType)}</strong><span>${escapeHtml(rec.note || 'No staff attendance is recorded for this date.')}</span></div>`;
    saveBtn.disabled = true;
    return;
  }
  const key = nonTeachingAttendanceKey(settings.currentTerm, settings.currentYear, date);
  const record = DB.get(KEYS.teacherAttendance, {})[key] || {};
  const entries = record.entries || record;
  const summary = nonTeachingAttendanceSummary(settings.currentTerm, settings.currentYear).summary;
  const timesOpen = calculateTimesOpen(settings.currentTerm, settings.currentYear);
  let html = attendanceSummaryHeader('Average Support Staff Attendance Ratio', timesOpen, averageAttendanceRatio(summary, timesOpen, true));
  html += '<div class="attendance-toolbar"><button type="button" id="nonTeachingAllPresent" class="btn-text">Mark All Present</button><button type="button" id="nonTeachingAllAbsent" class="btn-text">Mark All Absent</button><button type="button" id="nonTeachingUnmarkAll" class="btn-text">Unmark All</button></div>';
  html += '<div class="table-scroll"><table class="grades-table attendance-table"><thead><tr><th class="name-col">Staff member</th><th>Role</th><th>Status</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Excused</th><th>Leave</th><th>Attendance Ratio</th></tr></thead><tbody>';
  staff.forEach(person => {
    const status = String(entries[person.id] || '').toUpperCase();
    const row = summary[person.id] || {present:0,late:0,total:0,absent:0,excused:0,leave:0};
    html += `<tr><td class="name-col">${escapeHtml(person.name || 'Unnamed staff')}</td><td>${escapeHtml(person.role)}</td><td><select class="non-teaching-attendance-status" data-staff="${escapeHtml(String(person.id))}" aria-label="Attendance for ${escapeHtml(person.name || 'staff member')}"><option value="" ${!status?'selected':''}>— Not marked —</option><option value="P" ${status==='P'?'selected':''}>Present</option><option value="A" ${status==='A'?'selected':''}>Absent</option><option value="L" ${status==='L'?'selected':''}>Late</option><option value="E" ${status==='E'?'selected':''}>Excused</option><option value="O" ${status==='O'?'selected':''}>On Leave</option></select></td><td>${row.present}</td><td>${row.late}</td><td><strong>${row.total}</strong></td><td>${row.absent}</td><td>${row.excused}</td><td>${row.leave}</td><td><strong>${formatAttendanceRatio(attendanceRatio(row, timesOpen, true))}</strong></td></tr>`;
  });
  html += '</tbody></table></div>';
  html += `<p class="hint">${nonTeachingAttendanceRecordsForTerm(settings.currentTerm, settings.currentYear).filter(item => attendanceDayType(settings.currentTerm, settings.currentYear, item.date) === 'open').length} open-school Support Staff attendance day(s) recorded for ${escapeHtml(settings.currentTerm)} ${escapeHtml(settings.currentYear)}. Teacher attendance remains separate.</p>`;
  wrap.innerHTML = html;
  for (const [id,value] of [['nonTeachingAllPresent','P'],['nonTeachingAllAbsent','A'],['nonTeachingUnmarkAll','']]) document.getElementById(id).onclick = () => { wrap.querySelectorAll('.non-teaching-attendance-status').forEach(select => select.value = value); refreshAttendanceDailyPills(wrap); refreshAttendanceSaveState('nonTeaching'); };
  installAttendanceDailyPills(wrap);
  bindAttendanceSaveState(wrap, 'nonTeaching');
  refreshAttendanceSaveState('nonTeaching');
}

let editingSchoolCalendarDate = null;
let schoolCalendarTabState = null;
let editingSchoolCalendarTabDate = '';
const SCHOOL_CALENDAR_WEEK_START_KEY = 'schoolhub_calendar_week_start';

function schoolCalendarWeekStartsMonday() {
  try { return localStorage.getItem(SCHOOL_CALENDAR_WEEK_START_KEY) === 'monday'; }
  catch (_) { return false; }
}

function schoolCalendarInitialMonth(term, year) {
  const settings = DB.get(KEYS.settings, {});
  const today = new Date();
  if (String(settings.currentTerm || 'Term 1') === String(term)
      && String(settings.currentYear || today.getFullYear()) === String(year)) {
    return new Date(today.getFullYear(), today.getMonth(), 1);
  }
  const termDates = schoolCalendarTabDates(term, year);
  const start = termDates && parseDateOnly(termDates.start);
  return start ? new Date(start.getFullYear(), start.getMonth(), 1) : new Date(today.getFullYear(), today.getMonth(), 1);
}

function schoolCalendarTabDates(term, year) {
  const settings = DB.get(KEYS.settings, {});
  const item = settings.termDates && settings.termDates[termYearKey(term, year)];
  if (item && item.start && item.end && parseDateOnly(item.start) && parseDateOnly(item.end) && item.start <= item.end) {
    return { start: dateOnlyString(parseDateOnly(item.start)), end: dateOnlyString(parseDateOnly(item.end)) };
  }
  return String(settings.currentTerm || 'Term 1') === String(term) && String(settings.currentYear || '') === String(year)
    ? getTermDates(term, year) : null;
}

function schoolCalendarTabYears(term) {
  const settings = DB.get(KEYS.settings, {});
  const years = new Set();
  if (settings.currentYear) years.add(String(settings.currentYear));
  Object.keys(settings.termDates || {}).forEach(key => {
    const prefix = String(term) + '__';
    if (key.indexOf(prefix) === 0 && key.slice(prefix.length)) years.add(key.slice(prefix.length));
  });
  Object.values(DB.get(KEYS.schoolCalendar, {})).forEach(record => {
    if (record && String(record.term || '') === String(term) && record.year) years.add(String(record.year));
  });
  if (!years.size) years.add(String(new Date().getFullYear()));
  return Array.from(years).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

function schoolCalendarTabDateLabel(value) {
  const date = parseDateOnly(value);
  return date ? date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'Not set';
}

function schoolCalendarTermStatus(termDates, todayKey) {
  if (!termDates || !termDates.start || !termDates.end || termDates.start > termDates.end) return 'dates-missing';
  if (todayKey < termDates.start) return 'before-term';
  if (todayKey > termDates.end) return 'closed-term';
  return 'active-term';
}

function renderSchoolCalendarTab() {
  const wrap = document.getElementById('schoolCalendarTabWrap');
  if (!wrap) return;
  const settings = DB.get(KEYS.settings, {});
  const termList = Array.from(new Set([settings.currentTerm || 'Term 1', 'Term 1', 'Term 2', 'Term 3']));
  if (!schoolCalendarTabState) {
    const term = String(settings.currentTerm || 'Term 1');
    const year = String(settings.currentYear || new Date().getFullYear());
    schoolCalendarTabState = { term, year, month: schoolCalendarInitialMonth(term, year) };
  }
  if (termList.indexOf(schoolCalendarTabState.term) < 0) termList.unshift(schoolCalendarTabState.term);
  const term = schoolCalendarTabState.term;
  const year = schoolCalendarTabState.year;
  const month = schoolCalendarTabState.month || new Date();
  const monthStart = new Date(month.getFullYear(), month.getMonth(), 1);
  const monthEnd = new Date(month.getFullYear(), month.getMonth() + 1, 0);
  const monthStartKey = dateOnlyString(monthStart), monthEndKey = dateOnlyString(monthEnd);
  const termDates = schoolCalendarTabDates(term, year);
  const todayKey = attendanceDateToday();
  const termStatus = schoolCalendarTermStatus(termDates, todayKey);
  const records = schoolCalendarRecordsForTerm(term, year);
  const byDate = new Map(records.map(item => [item.date, item.record || {}]));
  const isCurrentPeriod = String(settings.currentTerm || 'Term 1') === String(term) && String(settings.currentYear || '') === String(year);
  const weekStartsMonday = schoolCalendarWeekStartsMonday();
  const offset = (monthStart.getDay() + (weekStartsMonday ? 6 : 0)) % 7;
  const weekdays = weekStartsMonday
    ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    : ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const daysInMonth = monthEnd.getDate();
  let schoolDays = 0, closedDays = 0, eventDays = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(month.getFullYear(), month.getMonth(), day), key = dateOnlyString(date);
    const inTerm = !termDates || (key >= termDates.start && key <= termDates.end);
    if (!inTerm || !isWeekdayDate(date)) continue;
    const type = String((byDate.get(key) || {}).type || '').toLowerCase();
    if (type === 'holiday' || type === 'midterm' || type === 'strike') closedDays++;
    else schoolDays++;
    if (type === 'event') eventDays++;
  }

  let html = '<div class="school-calendar-view">';
  html += '<div class="school-calendar-controls"><label>Term<select id="schoolCalendarTabTerm">';
  termList.forEach(value => { html += '<option value="' + escapeHtml(value) + '"' + (value === term ? ' selected' : '') + '>' + escapeHtml(value) + '</option>'; });
  html += '</select></label><label>School year<select id="schoolCalendarTabYear">';
  schoolCalendarTabYears(term).forEach(value => { html += '<option value="' + escapeHtml(value) + '"' + (value === year ? ' selected' : '') + '>' + escapeHtml(value) + '</option>'; });
  html += '</select></label><div class="school-calendar-period"><span>Term opens</span><strong>' + escapeHtml(termDates ? schoolCalendarTabDateLabel(termDates.start) : 'Set in Setup') + '</strong><span>Term closes</span><strong>' + escapeHtml(termDates ? schoolCalendarTabDateLabel(termDates.end) : 'Set in Setup') + '</strong></div></div>';
  html += '<div class="school-calendar-month-head"><button type="button" id="schoolCalendarPrevMonth" aria-label="Previous month">‹</button><h3>' + escapeHtml(monthStart.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })) + '</h3><button type="button" id="schoolCalendarToday" class="school-calendar-today">Today</button><button type="button" id="schoolCalendarNextMonth" aria-label="Next month">›</button></div>';
  html += '<div class="school-calendar-week-start" role="group" aria-label="First day of the week"><span>Week starts</span><button type="button" data-school-week-start="sunday" aria-pressed="' + (!weekStartsMonday) + '">Sunday</button><button type="button" data-school-week-start="monday" aria-pressed="' + weekStartsMonday + '">Monday</button></div>';
  html += '<div class="school-calendar-month-stats"><span><strong>' + schoolDays + '</strong> school days</span><span><strong>' + closedDays + '</strong> holidays / closures</span><span><strong>' + eventDays + '</strong> key events</span></div>';
  html += '<div class="school-calendar-grid" role="grid" aria-label="School calendar for ' + escapeHtml(monthStart.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })) + '">';
  weekdays.forEach(day => { html += '<div class="school-calendar-weekday" role="columnheader">' + day + '</div>'; });
  for (let blank = 0; blank < offset; blank++) html += '<div class="school-calendar-empty" role="gridcell"></div>';
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(month.getFullYear(), month.getMonth(), day), key = dateOnlyString(date);
    const record = byDate.get(key) || {}, type = String(record.type || '').toLowerCase();
    const inTerm = !termDates || (key >= termDates.start && key <= termDates.end);
    const closed = type === 'holiday' || type === 'midterm' || type === 'strike';
    const clickable = isWeekdayDate(date) && inTerm && !closed && isCurrentPeriod && termStatus === 'active-term';
    const classes = ['school-calendar-day'];
    if (!isWeekdayDate(date)) classes.push('is-weekend');
    if (!inTerm) classes.push('is-outside-term');
    if (closed) classes.push('is-closed');
    if (record.note) classes.push('has-note');
    if (key === todayKey) classes.push('is-today');
    if (clickable) classes.push('is-openable');
    const label = record.note || (type ? calendarLabel(type) : (inTerm && isWeekdayDate(date) ? 'School day' : ''));
    const content = '<span class="school-calendar-day-number">' + day + '</span>' + (label ? '<span class="school-calendar-day-note">' + escapeHtml(label) + '</span>' : '');
    const todayAttribute = key === todayKey ? ' aria-current="date"' : '';
    if (clickable) html += '<button type="button" role="gridcell" class="' + classes.join(' ') + '" data-school-date="' + key + '"' + todayAttribute + ' aria-label="Open attendance for ' + escapeHtml(schoolCalendarTabDateLabel(key) + (record.note ? ', ' + record.note : '')) + '">' + content + '</button>';
    else html += '<div role="gridcell" class="' + classes.join(' ') + '"' + todayAttribute + (label ? ' aria-label="' + escapeHtml(schoolCalendarTabDateLabel(key) + ', ' + label) + '"' : '') + '>' + content + '</div>';
  }
  const trailing = (7 - ((offset + daysInMonth) % 7)) % 7;
  for (let blank = 0; blank < trailing; blank++) html += '<div class="school-calendar-empty" role="gridcell"></div>';
  const calendarHelp = termStatus === 'closed-term'
    ? 'This term has closed. You can review previous dates, but attendance entry is unavailable until the next term becomes active.'
    : termStatus === 'before-term'
      ? 'This term has not opened yet. Review its dates now; attendance entry becomes available when the term begins.'
      : termStatus === 'dates-missing'
        ? 'Set valid Term opens and Term closes dates in Setup before entering attendance. You can still review calendar events.'
        : isCurrentPeriod
          ? 'Select an open weekday in the current term to go straight to its attendance register.'
          : 'You are viewing another term. Calendar dates remain available for review; select the active term to enter attendance.';
  html += '</div><p class="hint school-calendar-help" role="status">' + escapeHtml(calendarHelp) + '</p>';

  const agenda = records.filter(item => item.date >= monthStartKey && item.date <= monthEndKey);
  const termItems = [];
  if (termDates && termDates.start >= monthStartKey && termDates.start <= monthEndKey) termItems.push({ date: termDates.start, title: 'Term opens' });
  if (termDates && termDates.end >= monthStartKey && termDates.end <= monthEndKey) termItems.push({ date: termDates.end, title: 'Term closes' });
  const agendaItems = termItems.map(item => ({ date: item.date, title: item.title })).concat(agenda.map(item => ({ date: item.date, title: item.record.note || calendarLabel(String(item.record.type || '').toLowerCase()), item: true })));
  agendaItems.sort((a, b) => a.date.localeCompare(b.date));
  html += '<div class="school-calendar-agenda"><h3>Key dates this month</h3>';
  if (!agendaItems.length) html += '<p class="hint">No key dates have been added for this month.</p>';
  agendaItems.forEach(item => {
    html += '<div class="school-calendar-agenda-row"><time datetime="' + escapeHtml(item.date) + '">' + escapeHtml(schoolCalendarTabDateLabel(item.date)) + '</time><span>' + escapeHtml(item.title) + '</span>';
    if (item.item && isHeadTeacher()) html += '<span class="school-calendar-row-actions">' + rowActionIcon('edit', 'school-date-edit', 'data-edit-school-date', item.date, 'school date') + rowActionIcon('delete', 'school-date-remove', 'data-remove-school-date', item.date, 'school date') + '</span>';
    html += '</div>';
  });
  html += '</div>';

  if (isHeadTeacher()) {
    const editRecord = editingSchoolCalendarTabDate ? calendarRecord(term, year, editingSchoolCalendarTabDate) : null;
    let editorDate = editingSchoolCalendarTabDate || dateOnlyString(monthStart);
    if (!editingSchoolCalendarTabDate && termDates) {
      if (editorDate < termDates.start) editorDate = termDates.start;
      if (editorDate > termDates.end) editorDate = termDates.end;
    }
    html += '<div class="school-calendar-editor"><h3>' + (editingSchoolCalendarTabDate ? 'Edit key date' : 'Add a key date') + '</h3>';
    html += '<div class="school-calendar-editor-fields"><label>Date<input id="schoolCalendarTabDate" type="date" value="' + escapeHtml(editorDate) + '"></label><label>Type<select id="schoolCalendarTabType">';
    const selectedType = String(editRecord && editRecord.type || 'event').toLowerCase();
    [['event', 'School event (school open)'], ['holiday', 'Holiday'], ['midterm', 'Midterm break'], ['strike', 'Strike day']].forEach(option => { html += '<option value="' + option[0] + '"' + (selectedType === option[0] ? ' selected' : '') + '>' + option[1] + '</option>'; });
    html += '</select></label></div><label>Event name or note<input id="schoolCalendarTabNote" type="text" maxlength="160" placeholder="e.g. Fees due, sports day or Independence Day" value="' + escapeHtml(editRecord && editRecord.note || '') + '"></label><div class="school-calendar-editor-actions"><button type="button" id="schoolCalendarTabSave" class="btn-primary">' + (editingSchoolCalendarTabDate ? 'Save changes' : 'Add to calendar') + '</button>';
    if (editingSchoolCalendarTabDate) html += '<button type="button" id="schoolCalendarTabCancel" class="btn-secondary">Cancel edit</button>';
    html += '</div></div>';
  } else html += '<p class="hint school-calendar-readonly">School calendar dates are managed by the Head Teacher. You can still open an available school day to take attendance.</p>';
  html += '</div>';
  wrap.innerHTML = html;

  document.getElementById('schoolCalendarTabTerm').addEventListener('change', event => {
    schoolCalendarTabState.term = event.target.value;
    const years = schoolCalendarTabYears(schoolCalendarTabState.term);
    if (!years.includes(schoolCalendarTabState.year)) schoolCalendarTabState.year = years[0];
    editingSchoolCalendarTabDate = '';
    schoolCalendarTabState.month = schoolCalendarInitialMonth(schoolCalendarTabState.term, schoolCalendarTabState.year);
    renderSchoolCalendarTab();
  });
  document.getElementById('schoolCalendarTabYear').addEventListener('change', event => {
    schoolCalendarTabState.year = event.target.value;
    editingSchoolCalendarTabDate = '';
    schoolCalendarTabState.month = schoolCalendarInitialMonth(term, event.target.value);
    renderSchoolCalendarTab();
  });
  document.getElementById('schoolCalendarPrevMonth').addEventListener('click', () => { schoolCalendarTabState.month = new Date(monthStart.getFullYear(), monthStart.getMonth() - 1, 1); renderSchoolCalendarTab(); });
  document.getElementById('schoolCalendarNextMonth').addEventListener('click', () => { schoolCalendarTabState.month = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 1); renderSchoolCalendarTab(); });
  document.getElementById('schoolCalendarToday').addEventListener('click', () => {
    const today = new Date();
    schoolCalendarTabState.term = String(settings.currentTerm || 'Term 1');
    schoolCalendarTabState.year = String(settings.currentYear || today.getFullYear());
    schoolCalendarTabState.month = new Date(today.getFullYear(), today.getMonth(), 1);
    editingSchoolCalendarTabDate = '';
    renderSchoolCalendarTab();
  });
  wrap.querySelectorAll('[data-school-week-start]').forEach(button => button.addEventListener('click', () => {
    try { localStorage.setItem(SCHOOL_CALENDAR_WEEK_START_KEY, button.dataset.schoolWeekStart); } catch (_) {}
    renderSchoolCalendarTab();
  }));
  wrap.querySelectorAll('[data-school-date]').forEach(button => button.addEventListener('click', () => {
    const selectedDate = button.dataset.schoolDate;
    showView('attendance');
    setAttendanceMode('students');
    const dateInput = document.getElementById('attendanceDate');
    if (dateInput) { dateInput.value = selectedDate; renderAttendanceForm(); }
  }));
  wrap.querySelectorAll('[data-edit-school-date]').forEach(button => button.addEventListener('click', () => { editingSchoolCalendarTabDate = button.dataset.editSchoolDate; renderSchoolCalendarTab(); }));
  wrap.querySelectorAll('[data-remove-school-date]').forEach(button => button.addEventListener('click', async () => {
    if (!requireHeadTeacher('change the school calendar')) return;
    if (typeof window.canSaveLiveCalendarData === 'function' && !window.canSaveLiveCalendarData()) return;
    const date = button.dataset.removeSchoolDate, key = calendarKey(term, year, date);
    try {
      if (FIREBASE_ENABLED && currentSchoolId) {
        if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
        await saveCalendarChange(key, null);
        setLastSyncedNow();
      }
      const all = DB.get(KEYS.schoolCalendar, {});
      delete all[key];
      DB.set(KEYS.schoolCalendar, all, { skipCloudSync: true });
      auditAction('delete', 'schoolCalendar', key, 'Removed calendar date for ' + date);
      editingSchoolCalendarTabDate = '';
      refreshAttendanceAfterCalendarChange();
      renderSchoolCalendarTab();
    } catch (error) { alert('The calendar date was NOT removed. Existing data has been left unchanged.\n\n' + (error.message || error)); }
  }));
  const saveButton = document.getElementById('schoolCalendarTabSave');
  if (saveButton) saveButton.addEventListener('click', async () => {
    if (!requireHeadTeacher('change the school calendar')) return;
    if (typeof window.canSaveLiveCalendarData === 'function' && !window.canSaveLiveCalendarData()) return;
    const date = document.getElementById('schoolCalendarTabDate').value;
    const type = document.getElementById('schoolCalendarTabType').value;
    const note = document.getElementById('schoolCalendarTabNote').value.trim();
    if (!date) { alert('Choose a date for this calendar item.'); return; }
    if (type === 'event' && !note) { alert('Add a short name for this school event.'); return; }
    const selectedTermDates = schoolCalendarTabDates(term, year);
    if (selectedTermDates && (date < selectedTermDates.start || date > selectedTermDates.end)) { alert('Choose a date inside the selected term dates.'); return; }
    const key = calendarKey(term, year, date), previousDate = editingSchoolCalendarTabDate;
    const previousKey = previousDate ? calendarKey(term, year, previousDate) : '';
    const record = { term, year, date, type, note, updatedAt: new Date().toISOString() };
    try {
      if (FIREBASE_ENABLED && currentSchoolId) {
        if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
        await saveCalendarChange(key, { term, year, date, type, note }, previousKey && previousKey !== key ? previousKey : undefined);
        setLastSyncedNow();
      }
      const all = DB.get(KEYS.schoolCalendar, {});
      if (previousKey && previousKey !== key) delete all[previousKey];
      all[key] = record;
      DB.set(KEYS.schoolCalendar, all, { skipCloudSync: true });
      auditAction(previousDate ? 'update' : 'create', 'schoolCalendar', key, (previousDate ? 'Updated ' : 'Added ') + calendarLabel(type) + ' on ' + date + (note ? ': ' + note : ''));
      editingSchoolCalendarTabDate = '';
      const savedDate = parseDateOnly(date);
      schoolCalendarTabState.month = new Date(savedDate.getFullYear(), savedDate.getMonth(), 1);
      refreshAttendanceAfterCalendarChange();
      renderSchoolCalendarTab();
    } catch (error) { alert('The calendar item was NOT saved. Existing data has been left unchanged.\n\n' + (error.message || error)); }
  });
  const cancelButton = document.getElementById('schoolCalendarTabCancel');
  if (cancelButton) cancelButton.addEventListener('click', () => { editingSchoolCalendarTabDate = ''; renderSchoolCalendarTab(); });
}

function renderSchoolCalendar() {
  const wrap = document.getElementById('schoolCalendarWrap');
  if (!wrap) return;
  const settings = DB.get(KEYS.settings, {});
  const term = settings.currentTerm || 'Term 1';
  const year = settings.currentYear || '';
  const dates = getTermDates(term, year);
  const records = schoolCalendarRecordsForTerm(term, year);
  const timesOpen = calculateTimesOpen(term, year);
  const holidays = records.filter(x => String(x.record.type).toLowerCase() === 'holiday').length;
  const midterms = records.filter(x => String(x.record.type).toLowerCase() === 'midterm').length;
  let html = `<div class="attendance-summary-pills"><div class="attendance-summary-pill"><span>Times Open</span><strong>${timesOpen || 0} day${timesOpen === 1 ? '' : 's'}</strong></div><div class="attendance-summary-pill"><span>Holidays</span><strong>${holidays}</strong></div><div class="attendance-summary-pill"><span>Midterm</span><strong>${midterms}</strong></div><div class="attendance-summary-pill"><span>Strike Days</span><strong>${schoolCalendarRecordsForTerm(term,year).filter(x=>x.record.type==='strike').length}</strong></div></div>`;
  html += `<div class="calendar-editor"><h3>School Calendar</h3><p class="hint">${dates ? `Current term: ${escapeHtml(term)} ${escapeHtml(year)} · ${escapeHtml(dates.start)} to ${escapeHtml(dates.end)}` : 'Set the Term Opens and Term Closes dates in Setup first.'}</p>`;
  if (isTeacher()) html += '<p class="hint">School calendar dates are managed by your Head Teacher. Teachers can view the calendar and record pupil attendance in Students.</p>';
  html += '<div class="row"><label>Date<input type="date" id="calendarDate"></label><label>Day Type<select id="calendarType"><option value="open">School Open</option><option value="event">School Event (school open)</option><option value="holiday">Holiday</option><option value="midterm">Midterm</option><option value="strike">Strike</option></select></label></div>';
  html += '<label>Note / Occasion (optional)<input type="text" id="calendarNote" placeholder="e.g. Independence Day / Midterm Break"></label>';
  html += '<div class="attendance-toolbar"><button type="button" id="saveCalendarDay" class="btn-primary">Save Calendar Day</button><button type="button" id="clearCalendarDay" class="btn-text">Clear / Set School Open</button></div></div>';
  html += '<div class="table-scroll"><table class="grades-table attendance-table"><thead><tr><th>Date</th><th>Day</th><th>Type</th><th>Note</th><th>Action</th></tr></thead><tbody>';
  if (!records.length) html += '<tr><td colspan="5" class="empty">No holidays, midterm or strike days have been added for this term.</td></tr>';
  records.forEach(x => {
    const d = parseDateOnly(x.date);
    const day = d ? d.toLocaleDateString(undefined, {weekday:'short'}) : '';
    html += `<tr><td>${escapeHtml(x.date)}</td><td>${escapeHtml(day)}</td><td>${escapeHtml(calendarLabel(String(x.record.type || '').toLowerCase()))}</td><td>${escapeHtml(x.record.note || '')}</td><td><div class="calendar-row-actions">${rowActionIcon('edit', 'calendar-edit', 'data-date', x.date, 'calendar day')}${rowActionIcon('delete', 'calendar-delete', 'data-date', x.date, 'calendar day')}</div></td></tr>`;
  });
  html += '</tbody></table></div>';
  html += '<p class="hint">Only weekdays inside the term count toward Times Open. Holiday, Midterm and Strike days are excluded. Weekends are automatically excluded.</p>';
  wrap.innerHTML = html;
  const canEdit = isHeadTeacher();
  ['calendarDate','calendarType','calendarNote','saveCalendarDay','clearCalendarDay'].forEach(id => { const el=document.getElementById(id); if(el) el.disabled=!canEdit; });
  document.querySelectorAll('.calendar-edit').forEach(btn => btn.addEventListener('click', () => {
    const originalDate = btn.dataset.date;
    const rec = calendarRecord(term, year, originalDate) || {};
    editingSchoolCalendarDate = originalDate;
    document.getElementById('calendarDate').value = originalDate;
    document.getElementById('calendarType').value = rec.type || 'holiday';
    document.getElementById('calendarNote').value = rec.note || '';
    const saveBtn = document.getElementById('saveCalendarDay');
    if (saveBtn) saveBtn.textContent = 'Update Calendar Day';
  }));
  document.querySelectorAll('.calendar-delete').forEach(btn => btn.addEventListener('click', async () => {
    if (!requireHeadTeacher('change the school calendar')) return;
    const key = calendarKey(term, year, btn.dataset.date);
    try {
      if (FIREBASE_ENABLED && currentSchoolId) {
        if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
        await saveCalendarChange(key, null);
        setLastSyncedNow();
      }
      const all = DB.get(KEYS.schoolCalendar, {});
      delete all[key];
      DB.set(KEYS.schoolCalendar, all, {skipCloudSync:true});
      auditAction('delete', 'schoolCalendar', key, `Removed calendar exception for ${btn.dataset.date}`);
      refreshAttendanceAfterCalendarChange();
    } catch (error) {
      alert('The calendar day was NOT removed. Existing data has been left unchanged.\n\n' + (error.message || error));
    }
  }));
  document.getElementById('saveCalendarDay').addEventListener('click', async () => {
    if (!requireHeadTeacher('change the school calendar')) return;
    const date = document.getElementById('calendarDate').value;
    const type = document.getElementById('calendarType').value;
    const note = document.getElementById('calendarNote').value.trim();
    if (!date) { alert('Select a calendar date.'); return; }
    if (type === 'event' && !note) { alert('Add a short name for this school event.'); return; }
    const dates = getTermDates(term, year);
    if (dates && (date < dates.start || date > dates.end)) { alert('The calendar date must be inside the current term dates.'); return; }
    if (!isWeekdayDate(parseDateOnly(date)) && type !== 'event') { alert('This school calendar entry must be on a weekday. Weekends are automatically excluded from Times Open.'); return; }
    const all = DB.get(KEYS.schoolCalendar, {});
    const key = calendarKey(term, year, date);
    const originalDate = editingSchoolCalendarDate;
    const originalKey = originalDate ? calendarKey(term, year, originalDate) : '';
    const dateChanged = !!originalKey && originalKey !== key;
    try {
      if (FIREBASE_ENABLED && currentSchoolId) {
        if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
        await saveCalendarChange(key, type === 'open' ? null : { term, year, date, type, note }, dateChanged ? originalKey : undefined);
        setLastSyncedNow();
      }
      if (dateChanged) delete all[originalKey];
      if (type === 'open') delete all[key];
      else all[key] = { term, year, date, type, note, updatedAt: new Date().toISOString() };
      DB.set(KEYS.schoolCalendar, all, {skipCloudSync:true});
      const action = originalDate ? 'update' : (type === 'open' ? 'delete' : 'create');
      const summary = originalDate && originalDate !== date
        ? `Moved calendar exception ${originalDate} → ${date} · ${calendarLabel(type)}${note ? ` · ${note}` : ''}`
        : `Set ${date} as ${calendarLabel(type)}${note ? ` · ${note}` : ''}`;
      auditAction(action, 'schoolCalendar', key, summary);
      editingSchoolCalendarDate = null;
      refreshAttendanceAfterCalendarChange();
      alert(`School calendar updated: ${date} · ${calendarLabel(type)}.`);
    } catch (error) {
      alert('The school calendar was NOT changed. Existing data has been left unchanged.\n\n' + (error.message || error));
    }
  });
  document.getElementById('clearCalendarDay').addEventListener('click', async () => {
    if (!requireHeadTeacher('change the school calendar')) return;
    const date = document.getElementById('calendarDate').value;
    if (!date) { alert('Select a calendar date.'); return; }
    const key = calendarKey(term, year, date);
    try {
      if (FIREBASE_ENABLED && currentSchoolId) {
        if (cloudHydrationInProgress || !sessionDataReady) throw new Error('School data is still synchronizing.');
        await saveCalendarChange(key, null);
        setLastSyncedNow();
      }
      const all = DB.get(KEYS.schoolCalendar, {});
      delete all[key];
      DB.set(KEYS.schoolCalendar, all, {skipCloudSync:true});
      auditAction('delete', 'schoolCalendar', key, `Set ${date} as School Open`);
      refreshAttendanceAfterCalendarChange();
    } catch (error) {
      alert('The calendar day was NOT cleared. Existing data has been left unchanged.\n\n' + (error.message || error));
    }
  });
}

function attendanceSummaryClassStats(classId, term, year, timesOpen) {
  const students = getAccessibleStudents().filter(s => s.classId === classId);
  const result = { pupils: students.length, present: 0, late: 0, total: 0, absent: 0, averageRatio: null };
  const smap = attendanceSummary(classId, term, year).summary;
  const ratios = [];
  students.forEach(st => {
    const sm = smap[st.id] || { present: 0, late: 0, total: 0, absent: 0 };
    result.present += Number(sm.present || 0);
    result.late += Number(sm.late || 0);
    result.total += Number(sm.total || 0);
    result.absent += Number(sm.absent || 0);
    const ratio = attendanceRatio(sm, timesOpen, false);
    if (Number.isFinite(ratio)) ratios.push(ratio);
  });
  result.averageRatio = ratios.length ? ratios.reduce((a,b) => a+b, 0) / ratios.length : null;
  return result;
}

function attendanceReportOverallStudent(term, year, timesOpen) {
  const classes = getAccessibleClasses();
  let pupils = 0, present = 0, late = 0, total = 0, absent = 0;
  const ratios = [];
  classes.forEach(c => {
    const x = attendanceSummaryClassStats(c.id, term, year, timesOpen);
    pupils += x.pupils; present += x.present; late += x.late; total += x.total; absent += x.absent;
    if (Number.isFinite(x.averageRatio)) ratios.push(x.averageRatio);
  });
  return { pupils, present, late, total, absent, averageRatio: ratios.length ? ratios.reduce((a,b)=>a+b,0)/ratios.length : null };
}

function attendanceReportOverallTeacher(term, year, timesOpen) {
  const teachers = DB.get(KEYS.staff, []).filter(isTeacherStaffRecord);
  const smap = teacherAttendanceSummary(term, year).summary;
  let present = 0, late = 0, total = 0, absent = 0, excused = 0, leave = 0, strike = 0;
  const ratios = [];
  teachers.forEach(st => {
    const sm = smap[st.id] || { present:0, late:0, total:0, absent:0, excused:0, leave:0, strike:0 };
    present += Number(sm.present || 0); late += Number(sm.late || 0); total += Number(sm.total || 0);
    absent += Number(sm.absent || 0); excused += Number(sm.excused || 0); leave += Number(sm.leave || 0); strike += Number(sm.strike || 0);
    const ratio = attendanceRatio(sm, timesOpen, true);
    if (Number.isFinite(ratio)) ratios.push(ratio);
  });
  return { teachers: teachers.length, present, late, total, absent, excused, leave, strike, averageRatio: ratios.length ? ratios.reduce((a,b)=>a+b,0)/ratios.length : null };
}

function attendanceSummaryPrintHtml() {
  const settings = DB.get(KEYS.settings, {});
  const term = settings.currentTerm || 'Term 1';
  const year = settings.currentYear || '';
  const timesOpen = calculateTimesOpen(term, year);
  const calendar = schoolCalendarRecordsForTerm(term, year);
  const holidays = calendar.filter(x => String(x.record.type || '').toLowerCase() === 'holiday').length;
  const midterms = calendar.filter(x => String(x.record.type || '').toLowerCase() === 'midterm').length;
  const school = DB.get(KEYS.settings, {}).schoolName || 'School';
  const students = attendanceReportOverallStudent(term, year, timesOpen);
  const teachers = attendanceReportOverallTeacher(term, year, timesOpen);
  const classes = getAccessibleClasses();
  const staff = DB.get(KEYS.staff, []).filter(isTeacherStaffRecord);
  const teacherMap = teacherAttendanceSummary(term, year).summary;

  const esc = escapeHtml;
  let html = `<div class="attendance-print-report"><div class="attendance-report-heading"><h2>${esc(school)}</h2><h3>Attendance Summary Report</h3><p>${esc(term)} ${esc(year)}${timesOpen ? ` · Times Open: ${timesOpen} days` : ''}</p></div>`;
  html += `<div class="attendance-report-cards"><div><span>Times Open</span><strong>${timesOpen} days</strong></div><div><span>Holidays</span><strong>${holidays}</strong></div><div><span>Midterm</span><strong>${midterms}</strong></div><div><span>Strike Days</span><strong>${schoolCalendarRecordsForTerm(term,year).filter(x=>x.record.type==='strike').length}</strong></div><div><span>Pupils</span><strong>${students.pupils}</strong></div><div><span>Avg Pupil Ratio</span><strong>${formatAttendanceRatio(students.averageRatio)}</strong></div><div><span>Teachers</span><strong>${teachers.teachers}</strong></div><div><span>Avg Teacher Ratio</span><strong>${formatAttendanceRatio(teachers.averageRatio)}</strong></div></div>`;

  html += '<h3 class="attendance-report-section-title">Class Attendance</h3><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Class</th><th>Pupils</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Average Ratio</th></tr></thead><tbody>';
  if (!classes.length) html += '<tr><td colspan="7" class="empty">No accessible classes.</td></tr>';
  classes.forEach(c => { const x=attendanceSummaryClassStats(c.id,term,year,timesOpen); html += `<tr><td>${esc(c.name)}</td><td>${x.pupils}</td><td>${x.present}</td><td>${x.late}</td><td><strong>${x.total}</strong></td><td>${x.absent}</td><td><strong>${formatAttendanceRatio(x.averageRatio)}</strong></td></tr>`; });
  html += '</tbody></table></div>';

  if (isHeadTeacher()) {
    html += '<h3 class="attendance-report-section-title">Teacher Attendance</h3><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Teacher</th><th>Role</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Excused</th><th>Leave</th><th>On Strike</th><th>Ratio</th></tr></thead><tbody>';
    if (!staff.length) html += '<tr><td colspan="9" class="empty">No teaching staff.</td></tr>';
    staff.forEach(st => { const sm=teacherMap[st.id] || {present:0,late:0,total:0,absent:0,excused:0,leave:0, strike:0}; html += `<tr><td>${esc(st.name)}</td><td>${esc(st.role || 'Teacher')}</td><td>${sm.present}</td><td>${sm.late}</td><td><strong>${sm.total}</strong></td><td>${sm.absent}</td><td>${sm.excused}</td><td>${sm.leave}</td><td>${sm.strike||0}</td><td><strong>${formatAttendanceRatio(attendanceRatio(sm,timesOpen,true))}</strong></td></tr>`; });
    html += '</tbody></table></div>';
  }

  html += '<h3 class="attendance-report-section-title">School Calendar Exceptions</h3><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Date</th><th>Day</th><th>Type</th><th>Note</th></tr></thead><tbody>';
  if (!calendar.filter(x => String(x.record.type || '').toLowerCase() !== 'open').length) html += '<tr><td colspan="4" class="empty">No holidays, midterm or strike days recorded.</td></tr>';
  calendar.filter(x => String(x.record.type || '').toLowerCase() !== 'open').forEach(x => { const d=parseDateOnly(x.date); const day=d?d.toLocaleDateString(undefined,{weekday:'short'}):''; html += `<tr><td>${esc(x.date)}</td><td>${esc(day)}</td><td>${esc(calendarLabel(String(x.record.type||'').toLowerCase()))}</td><td>${esc(x.record.note||'')}</td></tr>`; });
  html += '</tbody></table></div><p class="attendance-report-footnote">Generated from SchoolHub attendance records. Late counts as attendance. Holidays, midterm days, strike days and weekends are excluded from Times Open.</p></div>';
  return html;
}


function attendanceCloudProofFor(field) {
  const scope = JSON.stringify([sessionGeneration, currentUid, currentSchoolId]);
  if (attendanceCloudProofScope !== scope) { attendanceCloudProof.clear(); attendanceCloudProofScope = scope; }
  if (!attendanceCloudProof.has(field)) attendanceCloudProof.set(field, new Map());
  return attendanceCloudProof.get(field);
}

function attendanceCloudFingerprint(record) {
  const clean = {...(record || {})};
  delete clean.updatedAt;
  const normalize = value => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])]));
    return value;
  };
  return stableSyncJson(normalize(clean));
}

function rememberAttendanceCloudRecord(field, key, record) {
  if (!['attendance','teacherAttendance'].includes(field)) return;
  attendanceCloudProofFor(field).set(String(key), attendanceCloudFingerprint(record));
}

function rememberAttendanceCloudSnapshot(field, snapshot) {
  if (!['attendance','teacherAttendance'].includes(field) || snapshot?.metadata?.fromCache !== false || snapshot.metadata.hasPendingWrites) return;
  const records = attendanceCloudProofFor(field), fresh = new Map();
  snapshot.forEach(doc => {
    const key = localKeyFromCloudId(doc.id), data = doc.data() || {};
    fresh.set(key, attendanceCloudFingerprint({...data, entries:data.entries || {}}));
  });
  records.clear();
  fresh.forEach((fingerprint, key) => records.set(key, fingerprint));
  if (!cloudHydrationInProgress) refreshAttendanceSummaryIfVisible();
}

function attendanceCloudState(field, key, record, marked) {
  if (!marked) return 'none';
  if (dirtyIdsFor(KEYS[field]).includes(String(key))) return syncErrors.has(KEYS[field]) ? 'issue' : 'device';
  if (attendanceCloudProofFor(field).get(String(key)) === attendanceCloudFingerprint(record)) return 'confirmed';
  if (!FIREBASE_ENABLED || !currentSchoolId) return 'device';
  if (cloudHydrationInProgress || !sessionDataReady) return 'checking';
  return 'unverified';
}

function attendanceCloudBadge(state) {
  const labels = {confirmed:'Confirmed in cloud',device:'Saved on device',issue:'Sync needs review',checking:'Checking cloud',unverified:'Cloud not verified',none:'No saved marks'};
  return `<span class="attendance-cloud-badge ${state}">${labels[state] || labels.unverified}</span>`;
}

function refreshAttendanceSummaryIfVisible() {
  const view = document.getElementById('view-attendance'), panel = document.getElementById('attendanceSummaryPanel');
  if (view && panel && !view.classList.contains('hidden') && !panel.classList.contains('hidden')) renderAttendanceSummary();
}

function attendanceCompletionForDate(term, year, date) {
  const parsedDate = parseDateOnly(date);
  let dayType = attendanceDayType(term, year, date);
  const termDates = getTermDates(term, year);
  if (parsedDate && !isWeekdayDate(parsedDate)) dayType = 'weekend';
  else if (termDates) {
    const ts = parseDateOnly(termDates.start);
    const te = parseDateOnly(termDates.end);
    if (ts && te && (parsedDate < ts || parsedDate > te)) dayType = 'outside';
  }
  const result = {
    date,
    dayType,
    student: { total: 0, full: 0, partial: 0, missing: 0, marked: 0, students: 0, rows: [] },
    teacher: { total: 0, full: 0, partial: 0, missing: 0, marked: 0, teachers: 0, key: '' },
    nonTeaching: { total: 0, full: 0, partial: 0, missing: 0, marked: 0, staff: 0, key: '' }
  };
  if (result.dayType !== 'open') return result;

  const attendance = DB.get(KEYS.attendance, {});
  const classes = getAccessibleClasses();
  const accessibleStudents = getAccessibleStudents();
  classes.forEach(c => {
    const students = accessibleStudents.filter(st => st.classId === c.id);
    const key = attendanceKey(c.id, term, year, date);
    const record = attendance[key] || {};
    const entries = record.entries || record;
    const marked = students.filter(st => String(entries && entries[st.id] || '').trim() !== '').length;
    result.student.rows.push({classInfo:c, pupils:students.length, marked, key, record});
    if (!students.length) return;
    result.student.total++;
    result.student.students += students.length;
    result.student.marked += marked;
    if (marked === students.length) result.student.full++;
    else if (marked > 0) result.student.partial++;
    else result.student.missing++;
  });

  if (isHeadTeacher()) {
    const teachers = DB.get(KEYS.staff, []).filter(isTeacherStaffRecord);
    result.teacher.total = teachers.length ? 1 : 0;
    result.teacher.teachers = teachers.length;
    result.teacher.key = teacherAttendanceKey(term, year, date);
    if (teachers.length) {
      const key = result.teacher.key;
      const record = DB.get(KEYS.teacherAttendance, {})[key] || {};
      const entries = record.entries || record;
      const marked = teachers.filter(st => String(entries && entries[st.id] || '').trim() !== '').length;
      result.teacher.marked = marked;
      if (marked === teachers.length) result.teacher.full = 1;
      else if (marked > 0) result.teacher.partial = 1;
      else result.teacher.missing = 1;
    }
    const nonTeaching = DB.get(KEYS.staff, []).filter(isNonTeachingStaffRecord);
    result.nonTeaching.total = nonTeaching.length ? 1 : 0;
    result.nonTeaching.staff = nonTeaching.length;
    result.nonTeaching.key = nonTeachingAttendanceKey(term, year, date);
    if (nonTeaching.length) {
      const record = DB.get(KEYS.teacherAttendance, {})[result.nonTeaching.key] || {};
      const entries = record.entries || record;
      const marked = nonTeaching.filter(st => String(entries && entries[st.id] || '').trim() !== '').length;
      result.nonTeaching.marked = marked;
      if (marked === nonTeaching.length) result.nonTeaching.full = 1;
      else if (marked > 0) result.nonTeaching.partial = 1;
      else result.nonTeaching.missing = 1;
    }
  }
  return result;
}

function attendanceCompletionTermSummary(term, year) {
  const result = {
    openDaysElapsed: calculateTimesOpen(term, year),
    student: { recordedDays: 0, fullyRecordedDays: 0, totalClassDays: 0, fullClassDays: 0, partialClassDays: 0, missingClassDays: 0 },
    teacher: { recordedDays: 0, fullyRecordedDays: 0 },
    nonTeaching: { recordedDays: 0, fullyRecordedDays: 0 }
  };
  const dates = getTermDates(term, year);
  if (!dates) return result;
  const start = parseDateOnly(dates.start), end = parseDateOnly(dates.end);
  if (!start || !end) return result;
  let limit = end;
  const today = parseDateOnly(new Date());
  if (today && today < limit && today >= start) limit = today;
  if (!today || today < start) return result;

  for (let d = new Date(start); d <= limit; d = addDaysDateOnly(d, 1)) {
    if (!isWeekdayDate(d)) continue;
    const date = dateOnlyString(d);
    if (attendanceDayType(term, year, date) !== 'open') continue;
    const day = attendanceCompletionForDate(term, year, date);
    if (day.student.total) {
      result.student.totalClassDays += day.student.total;
      result.student.fullClassDays += day.student.full;
      result.student.partialClassDays += day.student.partial;
      result.student.missingClassDays += day.student.missing;
      if (day.student.full > 0) result.student.recordedDays++;
      if (day.student.full === day.student.total) result.student.fullyRecordedDays++;
    }
    if (isHeadTeacher() && day.teacher.total) {
      if (day.teacher.full) result.teacher.recordedDays++;
      if (day.teacher.full === day.teacher.total) result.teacher.fullyRecordedDays++;
    }
    if (isHeadTeacher() && day.nonTeaching.total) {
      if (day.nonTeaching.full) result.nonTeaching.recordedDays++;
      if (day.nonTeaching.full === day.nonTeaching.total) result.nonTeaching.fullyRecordedDays++;
    }
  }
  return result;
}

function attendanceCompletionBadge(state) {
  if (state === 'complete') return '<span class="attendance-completion-badge complete">Complete</span>';
  if (state === 'partial') return '<span class="attendance-completion-badge partial">Partial</span>';
  if (state === 'empty') return '<span class="attendance-completion-badge empty">No roster</span>';
  return '<span class="attendance-completion-badge missing">Not recorded</span>';
}


function openSchoolDatesForTerm(term, year) {
  const dates = getTermDates(term, year);
  if (!dates) return [];
  const start = parseDateOnly(dates.start), end = parseDateOnly(dates.end);
  if (!start || !end || start > end) return [];
  const exceptions = new Map(schoolCalendarRecordsForTerm(term, year).map(x => [x.date, String(x.record.type || '').toLowerCase()]));
  const out = [];
  for (let d = new Date(start); d <= end; d = addDaysDateOnly(d, 1)) {
    if (!isWeekdayDate(d)) continue;
    const key = dateOnlyString(d);
    const type = exceptions.get(key);
    if (type === 'holiday' || type === 'midterm' || type === 'strike') continue;
    const today = parseDateOnly(attendanceDateToday());
    if (today && d > today) continue;
    out.push(key);
  }
  return out;
}

function studentAttendanceAnalysis(classId, term, year, timesOpen) {
  const students = getAccessibleStudents().filter(s => !classId || s.classId === classId);
  const classes = {};
  const byId = {};
  getAccessibleClasses().forEach(c => { classes[c.id] = c.name; });
  const summary = {};
  students.forEach(st => {
    const sm = { present: 0, late: 0, total: 0, absent: 0, recorded: 0, currentAbsenceStreak: 0, longestAbsenceStreak: 0 };
    const records = attendanceRecordsForTerm(st.classId, term, year);
    const statusByDate = {};
    records.forEach(({date, record}) => {
      if (attendanceDayType(term, year, date) !== 'open') return;
      const entries = record.entries || record;
      const status = String(entries && entries[st.id] || '').toUpperCase();
      if (status) statusByDate[date] = status;
      if (status === 'P') sm.present++;
      else if (status === 'L') sm.late++;
      else if (status === 'A') sm.absent++;
      if (status) sm.recorded++;
    });
    sm.total = sm.present + sm.late;
    const openDates = openSchoolDatesForTerm(term, year).filter(d => statusByDate[d]);
    let run = 0;
    openDates.forEach(d => {
      if (statusByDate[d] === 'A') { run++; sm.longestAbsenceStreak = Math.max(sm.longestAbsenceStreak, run); }
      else run = 0;
    });
    for (let i = openDates.length - 1; i >= 0; i--) {
      if (statusByDate[openDates[i]] === 'A') sm.currentAbsenceStreak++;
      else break;
    }
    sm.ratio = attendanceRatio(sm, timesOpen, false);
    sm.className = classes[st.classId] || st.classId || '';
    byId[st.id] = sm;
    summary[st.id] = sm;
  });
  return { students, summary: byId };
}

function teacherAttendanceAnalysis(term, year, timesOpen) {
  const teachers = DB.get(KEYS.staff, []).filter(isTeacherStaffRecord);
  const records = teacherAttendanceRecordsForTerm(term, year);
  const openDates = openSchoolDatesForTerm(term, year);
  const summary = {};
  teachers.forEach(st => {
    const sm = { present:0, late:0, total:0, absent:0, excused:0, leave:0, strike:0, recorded:0, currentAbsenceStreak:0, longestAbsenceStreak:0 };
    const statusByDate = {};
    records.forEach(({date, record}) => {
      if (attendanceDayType(term, year, date) !== 'open') return;
      const entries = record.entries || record;
      const status = String(entries && entries[st.id] || '').toUpperCase();
      if (status) statusByDate[date] = status;
      if (status) sm.recorded++;
      if (status === 'P') sm.present++;
      else if (status === 'L') sm.late++;
      else if (status === 'A') sm.absent++;
      else if (status === 'E') sm.excused++;
      else if (status === 'O') sm.leave++;
      else if (status === 'S') sm.strike++;
    });
    sm.total = sm.present + sm.late;
    let run = 0;
    openDates.filter(d => statusByDate[d]).forEach(d => {
      if (statusByDate[d] === 'A') { run++; sm.longestAbsenceStreak = Math.max(sm.longestAbsenceStreak, run); }
      else run = 0;
    });
    for (let i = openDates.length - 1; i >= 0; i--) {
      if (statusByDate[openDates[i]] === 'A') sm.currentAbsenceStreak++;
      else break;
    }
    sm.ratio = attendanceRatio(sm, timesOpen, true);
    summary[st.id] = sm;
  });
  return { teachers, summary };
}

function attendanceAnalyticsBuild(term, year, timesOpen) {
  /*
   * v38.9 UNIFIED ATTENDANCE ENGINE
   * ---------------------------------
   * Analytics must consume the same authoritative summaries used by the
   * Attendance and Reports tabs. The previous v38.8 implementation rebuilt
   * pupil totals from a separate class-map path. That path could disagree
   * with attendanceSummary(), producing 0% analytics while Reports showed
   * the correct attendance.
   */
  const classes = getAccessibleClasses();
  const students = getAccessibleStudents();
  const openDates = attendanceOpenDates(term, year);

  // Build one authoritative pupil summary per class, then enrich each pupil
  // with history-derived streaks. Totals, recorded marks and ratios all come
  // from attendanceSummary()/attendanceRatio().
  const classSummaryMaps = {};
  classes.forEach(c => {
    classSummaryMaps[c.id] = attendanceSummary(c.id, term, year).summary || {};
  });

  const pupilRows = students.map(st => {
    const base = classSummaryMaps[st.classId] && classSummaryMaps[st.classId][st.id]
      ? classSummaryMaps[st.classId][st.id]
      : { present: 0, late: 0, absent: 0, total: 0, recorded: 0 };

    const sm = {
      present: Number(base.present || 0),
      late: Number(base.late || 0),
      absent: Number(base.absent || 0),
      total: Number(base.total || 0),
      recorded: Number(base.recorded || 0)
    };
    sm.ratio = attendanceRatio(sm, timesOpen, false);
    sm.completion = timesOpen > 0 ? Math.min(100, (sm.recorded / timesOpen) * 100) : null;

    const history = attendanceReportPupilHistory(st, term, year);
    let current = 0, longest = 0, run = 0;
    history.forEach(r => {
      if (r.status === 'A') {
        run++;
        longest = Math.max(longest, run);
      } else {
        run = 0;
      }
    });
    current = run;
    sm.currentAbsenceStreak = current;
    sm.longestAbsenceStreak = longest;

    return { student: st, summary: sm };
  });

  // Teacher totals are already authoritative through teacherAttendanceSummary().
  const teacherData = teacherAttendanceAnalysis(term, year, timesOpen);
  const teacherRows = teacherData.teachers.map(st => ({
    staff: st,
    summary: teacherData.summary[st.id] || {
      present: 0, late: 0, total: 0, absent: 0,
      excused: 0, leave: 0, strike: 0, recorded: 0,
      ratio: null, currentAbsenceStreak: 0, longestAbsenceStreak: 0
    }
  }));

  // Daily figures use the same attendance status source as the daily
  // Attendance screen, while the term totals above use the canonical summary.
  const daily = openDates.map(date => {
    let pupilExpected = students.length;
    let pupilMarked = 0, pupilAttended = 0, pupilAbsent = 0, pupilLate = 0;

    students.forEach(st => {
      const status = attendanceStatusCodeForStudent(st.classId, term, year, date, st.id);
      if (status) pupilMarked++;
      if (status === 'P') pupilAttended++;
      else if (status === 'L') { pupilAttended++; pupilLate++; }
      else if (status === 'A') pupilAbsent++;
    });

    let teacherExpected = isHeadTeacher() ? teacherRows.length : 0;
    let teacherMarked = 0, teacherAttended = 0, teacherAbsent = 0, teacherLate = 0, teacherStrike = 0;
    if (isHeadTeacher()) {
      teacherRows.forEach(({ staff }) => {
        const status = attendanceStatusCodeForTeacher(term, year, date, staff.id);
        if (status) teacherMarked++;
        if (status === 'P') teacherAttended++;
        else if (status === 'L') { teacherAttended++; teacherLate++; }
        else if (status === 'A') teacherAbsent++;
        else if (status === 'S'){teacherStrike++;if(DB.get(KEYS.settings,{}).teacherStrikeRatioPolicy==='exclude')teacherExpected--;}
      });
    }

    return {
      date,
      pupilExpected,
      pupilMarked,
      pupilAttended,
      pupilAbsent,
      pupilLate,
      pupilCompletion: pupilExpected ? (pupilMarked / pupilExpected) * 100 : null,
      pupilRate: pupilExpected ? (pupilAttended / pupilExpected) * 100 : null,
      teacherExpected,
      teacherMarked,
      teacherAttended,
      teacherAbsent,
      teacherLate, teacherStrike,
      teacherCompletion: teacherExpected ? (teacherMarked / teacherExpected) * 100 : null,
      teacherRate: teacherExpected ? (teacherAttended / teacherExpected) * 100 : null
    };
  });

  // School-level attendance rate is total attended marks divided by total
  // expected marks. Completion is recorded marks divided by expected marks.
  const pupilAttended = pupilRows.reduce((n, x) => n + Number(x.summary.total || 0), 0);
  const pupilAbsent = pupilRows.reduce((n, x) => n + Number(x.summary.absent || 0), 0);
  const pupilLate = pupilRows.reduce((n, x) => n + Number(x.summary.late || 0), 0);
  const pupilRecorded = pupilRows.reduce((n, x) => n + Number(x.summary.recorded || 0), 0);
  const pupilExpected = students.length * Number(timesOpen || 0);
  const pupilCompletion = pupilExpected > 0 ? Math.min(100, (pupilRecorded / pupilExpected) * 100) : null;
  const pupilRate = pupilExpected > 0 ? Math.min(100, (pupilAttended / pupilExpected) * 100) : null;

  const teacherAttended = teacherRows.reduce((n, x) => n + Number(x.summary.total || 0), 0);
  const teacherAbsent = teacherRows.reduce((n, x) => n + Number(x.summary.absent || 0), 0);
  const teacherStrike = teacherRows.reduce((n,x)=>n+Number(x.summary.strike||0),0);
  const teacherLate = teacherRows.reduce((n, x) => n + Number(x.summary.late || 0), 0);
  const teacherRecorded = teacherRows.reduce((n, x) => n + Number(x.summary.recorded || 0), 0);
  const teacherExpected = teacherRows.reduce((n, x) =>
    n + Math.max(0, Number(timesOpen || 0) - Number(x.summary.excused || 0) - Number(x.summary.leave || 0) - (DB.get(KEYS.settings,{}).teacherStrikeRatioPolicy==='exclude'?Number(x.summary.strike||0):0)), 0);
  const teacherCompletionDenominator = teacherRows.reduce((n, x) =>
    n + Math.max(0, Number(timesOpen || 0) - Number(x.summary.excused || 0) - Number(x.summary.leave || 0) - (DB.get(KEYS.settings,{}).teacherStrikeRatioPolicy==='exclude'?Number(x.summary.strike||0):0)), 0);
  const teacherCompletion = teacherCompletionDenominator > 0
    ? Math.min(100, (teacherRecorded / teacherCompletionDenominator) * 100)
    : null;
  const teacherRate = teacherExpected > 0 ? Math.min(100, (teacherAttended / teacherExpected) * 100) : null;

  const classRows = classes.map(c => {
    const rows = pupilRows.filter(x => x.student.classId === c.id);
    const expected = rows.length * Number(timesOpen || 0);
    const attended = rows.reduce((n, x) => n + Number(x.summary.total || 0), 0);
    const absent = rows.reduce((n, x) => n + Number(x.summary.absent || 0), 0);
    const late = rows.reduce((n, x) => n + Number(x.summary.late || 0), 0);
    const marked = rows.reduce((n, x) => n + Number(x.summary.recorded || 0), 0);
    const ratios = rows.map(x => x.summary.ratio).filter(Number.isFinite);
    return {
      classInfo: c,
      pupils: rows.length,
      expected,
      attended,
      absent,
      late,
      marked,
      completion: expected > 0 ? Math.min(100, (marked / expected) * 100) : null,
      ratio: expected > 0 ? Math.min(100, (attended / expected) * 100) : null,
      averageIndividualRatio: ratios.length ? ratios.reduce((a, b) => a + b, 0) / ratios.length : null
    };
  });

  return {
    classes,
    students,
    teachers: teacherRows,
    pupilRows,
    teacherRows,
    classRows,
    daily,
    pupilRate,
    pupilCompletion,
    pupilAttended,
    pupilAbsent,
    pupilLate,
    teacherRate,
    teacherCompletion,
    teacherAttended,
    teacherAbsent,
    teacherLate,
    teacherStrike,
    openDates
  };
}

function analyticsPercentBar(value, label, cssClass='') {
  const v = Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
  return `<div class="attendance-analytics-bar ${cssClass}"><span style="width:${v.toFixed(1)}%"></span></div><div class="attendance-analytics-bar-label"><span>${escapeHtml(label)}</span><strong>${Number.isFinite(value) ? value.toFixed(1)+'%' : '—'}</strong></div>`;
}

function renderAttendanceAnalysis() {
  const wrap = document.getElementById('attendanceAnalysisWrap');
  if (!wrap) return;
  const settings = DB.get(KEYS.settings, {});
  const term = settings.currentTerm || '';
  const year = settings.currentYear || '';
  if (!term || !year) { wrap.innerHTML = '<p class="empty">' + (isTeacher() ? 'Your school term and academic year are not available. Retry Sync Center; if they remain missing, ask your Head Teacher to save them in Setup.' : 'Set the current Term and Academic Year in Setup first.') + '</p>'; return; }

  const timesOpen = calculateTimesOpen(term, year);
  const data = attendanceAnalyticsBuild(term, year, timesOpen);
  const threshold = 75;
  const lowPupils = data.pupilRows.filter(x=>Number.isFinite(x.summary.ratio) && x.summary.ratio < threshold).sort((a,b)=>a.summary.ratio-b.summary.ratio);
  const lowTeachers = data.teacherRows.filter(x=>Number.isFinite(x.summary.ratio) && x.summary.ratio < threshold).sort((a,b)=>a.summary.ratio-b.summary.ratio);
  const avgPupil = data.pupilRows.map(x=>x.summary.ratio).filter(Number.isFinite);
  const avgTeacher = data.teacherRows.map(x=>x.summary.ratio).filter(Number.isFinite);
  const avgPupilRatio = avgPupil.length ? avgPupil.reduce((a,b)=>a+b,0)/avgPupil.length : null;
  const avgTeacherRatio = avgTeacher.length ? avgTeacher.reduce((a,b)=>a+b,0)/avgTeacher.length : null;
  const avgCompletion = data.daily.length ? data.daily.reduce((n,d)=>n+(d.pupilCompletion||0),0)/data.daily.length : null;
  const bestClass = data.classRows.filter(x=>Number.isFinite(x.ratio)&&x.pupils).sort((a,b)=>b.ratio-a.ratio)[0];
  const concernClass = data.classRows.filter(x=>Number.isFinite(x.ratio)&&x.pupils).sort((a,b)=>a.ratio-b.ratio)[0];

  let html = `<div class="attendance-analytics-head"><div><h3>Attendance Analytics</h3><p class="hint">${escapeHtml(term)} ${escapeHtml(year)} · ${timesOpen} school-open day${timesOpen===1?'':'s'} · data excludes weekends, holidays, midterm and strike days.</p></div></div>`;
  html += `<div class="attendance-analysis-cards"><div><span>Pupil Attendance Rate</span><strong>${formatAttendanceRatio(data.pupilRate)}</strong></div><div><span>Pupil Completion</span><strong>${formatAttendanceRatio(data.pupilCompletion)}</strong></div>${isHeadTeacher()?`<div><span>Teacher Attendance Rate</span><strong>${formatAttendanceRatio(data.teacherRate)}</strong></div><div><span>Teacher Completion</span><strong>${formatAttendanceRatio(data.teacherCompletion)}</strong></div>`:''}<div><span>Total Pupil Absences</span><strong>${data.pupilAbsent}</strong></div><div><span>Total Pupil Late</span><strong>${data.pupilLate}</strong></div>${isHeadTeacher()?`<div><span>Teacher Absences</span><strong>${data.teacherAbsent}</strong></div><div><span>Teacher Late</span><strong>${data.teacherLate}</strong></div><div><span>Teacher On Strike</span><strong>${data.teacherStrike||0}</strong></div>`:''}</div>`;
  if (isHeadTeacher()) {
    const support = attendanceReportNonTeachingRows(term, year, timesOpen);
    const supportRate = support.length ? averageAttendanceRatio(Object.fromEntries(support.map(row => [row.staff.id, row.stats])), timesOpen, true) : null;
    const count = key => support.reduce((total, row) => total + Number(row.stats[key] || 0), 0);
    html += `<h4 class="attendance-analysis-section-title">Support Staff · ${escapeHtml(term)} ${escapeHtml(year)} through today</h4><div class="attendance-analysis-cards"><div><span>Attendance Rate</span><strong>${formatAttendanceRatio(supportRate)}</strong></div><div><span>Absences</span><strong>${count('absent')}</strong></div><div><span>Late</span><strong>${count('late')}</strong></div><div><span>On Strike</span><strong>${count('strike')}</strong></div></div><p class="hint">${timesOpen} open school day(s); Support Staff are excluded from the teacher attendance ratio.</p>`;
  }

  html += `<div class="attendance-analytics-grid"><div class="attendance-analytics-panel"><h4>School Performance</h4><p class="hint">Average individual ratios and daily recording completion.</p><div class="attendance-analytics-metric"><span>Average Pupil Ratio</span>${analyticsPercentBar(avgPupilRatio,'Pupils')}</div>${isHeadTeacher()?`<div class="attendance-analytics-metric"><span>Average Teacher Ratio</span>${analyticsPercentBar(avgTeacherRatio,'Teachers')}</div>`:''}<div class="attendance-analytics-metric"><span>Average Pupil Recording Completion</span>${analyticsPercentBar(avgCompletion,'Recorded')}</div>${bestClass?`<div class="attendance-analytics-highlight"><span>Best-performing class</span><strong>${escapeHtml(bestClass.classInfo.name)} · ${formatAttendanceRatio(bestClass.ratio)}</strong></div>`:''}${concernClass&&concernClass!==bestClass?`<div class="attendance-analytics-highlight"><span>Class needing attention</span><strong>${escapeHtml(concernClass.classInfo.name)} · ${formatAttendanceRatio(concernClass.ratio)}</strong></div>`:''}</div>`;
  html += `<div class="attendance-analytics-panel"><h4>Attendance Distribution</h4><div class="attendance-analytics-distribution"><div><strong>${data.pupilAttended}</strong><span>Present + Late</span></div><div><strong>${data.pupilAbsent}</strong><span>Absent</span></div><div><strong>${data.pupilRows.reduce((n,x)=>n+x.summary.recorded,0)}</strong><span>Recorded pupil marks</span></div>${isHeadTeacher()?`<div><strong>${data.teacherAttended}</strong><span>Teacher Present + Late</span></div><div><strong>${data.teacherAbsent}</strong><span>Teacher Absent</span></div>`:''}</div><p class="hint">An unrecorded mark is not treated as Present or Absent, but it reduces the attendance/completion rate.</p></div></div>`;

  html += `<h4 class="attendance-analysis-section-title">Class Comparison</h4><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Class</th><th>Pupils</th><th>Present + Late</th><th>Absent</th><th>Completion</th><th>Attendance Rate</th></tr></thead><tbody>`;
  if(!data.classRows.length) html += '<tr><td colspan="6" class="empty">No classes found.</td></tr>';
  data.classRows.forEach(x=>{html+=`<tr><td>${escapeHtml(x.classInfo.name)}</td><td>${x.pupils}</td><td>${x.attended}</td><td>${x.absent}</td><td>${formatAttendanceRatio(x.completion)}</td><td><strong>${formatAttendanceRatio(x.ratio)}</strong></td></tr>`;});
  html += '</tbody></table></div>';

  html += `<h4 class="attendance-analysis-section-title">Daily Attendance Trend</h4><div class="attendance-analytics-trend">`;
  if(!data.daily.length) html += '<p class="empty">No open-school dates are available for this term.</p>';
  data.daily.forEach(d=>{const day=parseDateOnly(d.date);const label=day?day.toLocaleDateString(undefined,{day:'2-digit',month:'short'}):d.date;html+=`<div class="attendance-analytics-day"><div class="attendance-analytics-day-head"><strong>${escapeHtml(label)}</strong><span>${d.pupilMarked}/${d.pupilExpected} pupils marked</span></div>${analyticsPercentBar(d.pupilRate,'Attendance')}${analyticsPercentBar(d.pupilCompletion,'Completion')}${isHeadTeacher()&&d.teacherExpected?analyticsPercentBar(d.teacherRate,'Teacher attendance'):''}</div>`;});
  html += '</div>';

  html += `<div class="attendance-analytics-grid"><div class="attendance-analytics-panel"><h4>Pupils Requiring Attention</h4><p class="hint">Below ${threshold}% attendance ratio.</p><div class="attendance-analytics-risk-list">`;
  if(!lowPupils.length) html += '<p class="empty">No pupils are below the 75% threshold.</p>';
  lowPupils.slice(0,10).forEach(x=>html+=`<div><span>${escapeHtml(x.student.name)} <small>${escapeHtml((data.classRows.find(c=>c.classInfo.id===x.student.classId)||{}).classInfo?.name||'')}</small></span><strong>${formatAttendanceRatio(x.summary.ratio)}</strong></div>`);
  html += '</div></div>';
  if(isHeadTeacher()) {
    html += `<div class="attendance-analytics-panel"><h4>Teachers Requiring Attention</h4><p class="hint">Below ${threshold}% attendance ratio.</p><div class="attendance-analytics-risk-list">`;
    if(!lowTeachers.length) html += '<p class="empty">No teachers are below the 75% threshold.</p>';
    lowTeachers.slice(0,10).forEach(x=>html+=`<div><span>${escapeHtml(x.staff.name)} <small>${escapeHtml(x.staff.role||'Teacher')}</small></span><strong>${formatAttendanceRatio(x.summary.ratio)}</strong></div>`);
    html += '</div></div>';
  }
  html += '</div>';
  html += `<p class="hint">Analytics uses Present + Late as attendance. Pupil ratios use Times Open as the denominator. Teacher ratios exclude approved Excused and On Leave days; individual On Strike days follow the saved strike ratio policy. Completion measures whether attendance was actually recorded.</p>`;
  wrap.innerHTML = html;
}

function renderAttendanceSummary() {
  const wrap = document.getElementById('attendanceSummaryWrap');
  if (!wrap) return;
  const settings = DB.get(KEYS.settings, {});
  const term = settings.currentTerm || '';
  const year = settings.currentYear || '';
  if (!term || !year) { wrap.innerHTML = '<p class="empty">' + (isTeacher() ? 'Your school term and academic year are not available. Retry Sync Center; if they remain missing, ask your Head Teacher to save them in Setup.' : 'Set the current Term and Academic Year in Setup first.') + '</p>'; return; }
  const timesOpen = calculateTimesOpen(term, year);
  const monitoringDate = attendanceNearestOpenDate(term, year, document.getElementById('attendanceSummaryDate')?.value || attendanceDateToday());
  const completion = attendanceCompletionForDate(term, year, monitoringDate);
  const completionTerm = attendanceCompletionTermSummary(term, year);
  const students = attendanceReportOverallStudent(term, year, timesOpen);
  const teachers = attendanceReportOverallTeacher(term, year, timesOpen);
  const calendar = schoolCalendarRecordsForTerm(term, year);
  const holidays = calendar.filter(x => String(x.record.type || '').toLowerCase() === 'holiday').length;
  const midterms = calendar.filter(x => String(x.record.type || '').toLowerCase() === 'midterm').length;
  let html = `<div class="attendance-dashboard"><div class="attendance-dashboard-head"><div><h3>Attendance Dashboard</h3><p class="hint">${escapeHtml(term)} ${escapeHtml(year)} · completion monitoring</p></div><label>Monitoring Date<input type="date" id="attendanceSummaryDate" value="${escapeHtml(monitoringDate)}"></label></div>`;
  html += `<div class="attendance-dashboard-cards"><div><span>Times Open</span><strong>${timesOpen} days</strong><small>school-open days elapsed</small></div><div><span>Student Attendance Days</span><strong>${completionTerm.student.fullyRecordedDays} / ${timesOpen}</strong><small>fully recorded school days on this device</small></div><div><span>Class Completion</span><strong>${completionTerm.student.fullClassDays} / ${completionTerm.student.totalClassDays || 0}</strong><small>class-days fully recorded on this device</small></div>${isHeadTeacher() ? `<div><span>Teacher Attendance Days</span><strong>${completionTerm.teacher.fullyRecordedDays} / ${timesOpen}</strong><small>fully recorded days on this device</small></div><div><span>Support Staff Attendance Days</span><strong>${completionTerm.nonTeaching.fullyRecordedDays} / ${timesOpen}</strong><small>fully recorded days on this device</small></div>` : ''}</div>`;
  if (completion.dayType !== 'open') {
    html += monitoringDate ? `<div class="attendance-dashboard-alert"><strong>${escapeHtml(calendarLabel(completion.dayType))}</strong><span>No attendance is expected on ${escapeHtml(monitoringDate)}. ${escapeHtml((calendarRecord(term, year, monitoringDate) || {}).note || '')}</span></div>` : '<div class="attendance-dashboard-alert">No open school day is configured within this term.</div>';
  } else {
    html += `<div class="attendance-completion-grid"><div><h4>Student Attendance Completion</h4><div class="completion-progress"><span style="width:${completion.student.total ? Math.round((completion.student.full / completion.student.total) * 100) : 0}%"></span></div><p><strong>${completion.student.full}</strong> complete · <strong>${completion.student.partial}</strong> partial · <strong>${completion.student.missing}</strong> not recorded of ${completion.student.total} class(es)</p></div>`;
    if (isHeadTeacher()) {
      html += `<div><h4>Teacher Attendance Completion</h4><div class="completion-progress"><span style="width:${completion.teacher.full ? 100 : 0}%"></span></div><p><strong>${completion.teacher.marked} / ${completion.teacher.teachers}</strong> marked · ${attendanceCompletionBadge(!completion.teacher.total ? 'empty' : completion.teacher.full ? 'complete' : completion.teacher.partial ? 'partial' : 'missing')}</p></div>`;
      html += `<div><h4>Support Staff Completion</h4><div class="completion-progress"><span style="width:${completion.nonTeaching.full ? 100 : 0}%"></span></div><p><strong>${completion.nonTeaching.marked} / ${completion.nonTeaching.staff}</strong> marked · ${attendanceCompletionBadge(!completion.nonTeaching.total ? 'empty' : completion.nonTeaching.full ? 'complete' : completion.nonTeaching.partial ? 'partial' : 'missing')}</p></div>`;
    }
    html += '</div>';
    html += '<p class="attendance-cloud-explainer">Completion counts marks saved on this device. Cloud confirmation is shown for each register below.</p>';
    html += '<h4 class="attendance-dashboard-section-title">Daily Class Completion</h4><div class="table-scroll"><table class="grades-table attendance-report-table attendance-completion-table"><thead><tr><th>Class</th><th>Pupils</th><th>Marked</th><th>Completion</th><th>Cloud</th></tr></thead><tbody>';
    if (!completion.student.rows.length) html += '<tr><td colspan="5" class="empty">No accessible classes.</td></tr>';
    completion.student.rows.forEach(row => {
      const state = !row.pupils ? 'empty' : row.marked === row.pupils ? 'complete' : row.marked ? 'partial' : 'missing';
      const cloud = attendanceCloudState('attendance', row.key, row.record, row.marked);
      html += `<tr><td>${escapeHtml(row.classInfo.name)}</td><td>${row.pupils}</td><td>${row.marked} / ${row.pupils}</td><td>${attendanceCompletionBadge(state)}</td><td>${attendanceCloudBadge(cloud)}</td></tr>`;
    });
    html += '</tbody></table></div>';
    if (isHeadTeacher()) {
      const staffRecords = DB.get(KEYS.teacherAttendance, {});
      for (const [label, group, countLabel] of [['Teacher', completion.teacher, 'teachers'], ['Support Staff', completion.nonTeaching, 'staff members']]) {
        const state = !group.total ? 'empty' : group.full ? 'complete' : group.partial ? 'partial' : 'missing';
        const record = staffRecords[group.key] || {};
        const cloud = attendanceCloudState('teacherAttendance', group.key, record, group.marked);
        html += `<h4 class="attendance-dashboard-section-title">Daily ${label} Completion</h4><div class="attendance-dashboard-inline"><span>${group.marked} / ${group[label === 'Teacher' ? 'teachers' : 'staff']} ${countLabel} marked</span>${attendanceCompletionBadge(state)}${attendanceCloudBadge(cloud)}</div>`;
      }
    }
  }
  html += '</div>';
  html += `<div class="attendance-summary-report-head"><div><h3>Attendance Summary</h3><p class="hint">${escapeHtml(term)} ${escapeHtml(year)}${timesOpen ? ` · ${timesOpen} school-open day(s)` : ''}</p></div><div class="attendance-summary-report-actions"><button type="button" id="printAttendanceSummaryBtn" class="btn-primary">Print Report</button><button type="button" id="pdfAttendanceSummaryBtn" class="btn-primary">Download Report</button></div></div>`;
  html += `<div class="attendance-report-cards"><div><span>Times Open</span><strong>${timesOpen} days</strong></div><div><span>Holidays</span><strong>${holidays}</strong></div><div><span>Midterm</span><strong>${midterms}</strong></div><div><span>Strike Days</span><strong>${schoolCalendarRecordsForTerm(term,year).filter(x=>x.record.type==='strike').length}</strong></div><div><span>Pupils</span><strong>${students.pupils}</strong></div><div><span>Average Pupil Ratio</span><strong>${formatAttendanceRatio(students.averageRatio)}</strong></div>${isHeadTeacher() ? `<div><span>Teachers</span><strong>${teachers.teachers}</strong></div><div><span>Average Teacher Ratio</span><strong>${formatAttendanceRatio(teachers.averageRatio)}</strong></div>` : ''}</div>`;
  html += '<div class="attendance-report-note">Attendance ratios use Times Open. Present and Late count as attendance. Approved teacher Excused and On Leave days are excluded from the individual teacher denominator. Individual On Strike days follow the saved strike ratio policy.</div>';
  html += '<h3 class="attendance-report-section-title">Class Attendance</h3><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Class</th><th>Pupils</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Average Ratio</th></tr></thead><tbody>';
  const classes=getAccessibleClasses();
  if (!classes.length) html += '<tr><td colspan="7" class="empty">No accessible classes.</td></tr>';
  classes.forEach(c=>{const x=attendanceSummaryClassStats(c.id,term,year,timesOpen); html += `<tr><td>${escapeHtml(c.name)}</td><td>${x.pupils}</td><td>${x.present}</td><td>${x.late}</td><td><strong>${x.total}</strong></td><td>${x.absent}</td><td><strong>${formatAttendanceRatio(x.averageRatio)}</strong></td></tr>`;});
  html += '</tbody></table></div>';
  if (isHeadTeacher()) {
    const staff=DB.get(KEYS.staff,[]).filter(isTeacherStaffRecord); const smap=teacherAttendanceSummary(term,year).summary;
    html += '<h3 class="attendance-report-section-title">Teacher Attendance</h3><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Teacher</th><th>Role</th><th>Present</th><th>Late</th><th>Total</th><th>Absent</th><th>Excused</th><th>Leave</th><th>On Strike</th><th>Ratio</th></tr></thead><tbody>';
    if(!staff.length) html += '<tr><td colspan="9" class="empty">No teaching staff.</td></tr>';
    staff.forEach(st=>{const sm=smap[st.id]||{present:0,late:0,total:0,absent:0,excused:0,leave:0, strike:0}; html += `<tr><td>${escapeHtml(st.name)}</td><td>${escapeHtml(st.role||'Teacher')}</td><td>${sm.present}</td><td>${sm.late}</td><td><strong>${sm.total}</strong></td><td>${sm.absent}</td><td>${sm.excused}</td><td>${sm.leave}</td><td>${sm.strike||0}</td><td><strong>${formatAttendanceRatio(attendanceRatio(sm,timesOpen,true))}</strong></td></tr>`;});
    html += '</tbody></table></div>';
    const supportRows = attendanceReportNonTeachingRows(term, year, timesOpen);
    const supportTotals = supportRows.reduce((totals, row) => { for (const key of ['absent','late','strike']) totals[key] += Number(row.stats[key] || 0); return totals; }, {absent:0,late:0,strike:0});
    const supportRate = supportRows.length ? averageAttendanceRatio(Object.fromEntries(supportRows.map(row => [row.staff.id, row.stats])), timesOpen, true) : null;
    html += `<div class="attendance-report-cards"><div><span>Support Staff Attendance Rate</span><strong>${formatAttendanceRatio(supportRate)}</strong></div><div><span>Support Staff Absences</span><strong>${supportTotals.absent}</strong></div><div><span>Support Staff Late</span><strong>${supportTotals.late}</strong></div><div><span>Support Staff On Strike</span><strong>${supportTotals.strike}</strong></div></div><p class="hint">Support Staff figures cover ${escapeHtml(term)} ${escapeHtml(year)} through today, using ${timesOpen} open school day(s). They are separate from teacher figures.</p>`;
  }
  html += '<h3 class="attendance-report-section-title">Calendar Exceptions</h3><div class="table-scroll"><table class="grades-table attendance-report-table"><thead><tr><th>Date</th><th>Day</th><th>Type</th><th>Note</th></tr></thead><tbody>';
  const exceptions=calendar.filter(x=>String(x.record.type||'').toLowerCase()!=='open');
  if(!exceptions.length) html += '<tr><td colspan="4" class="empty">No holidays, midterm or strike days recorded.</td></tr>';
  exceptions.forEach(x=>{const d=parseDateOnly(x.date); const day=d?d.toLocaleDateString(undefined,{weekday:'short'}):''; html += `<tr><td>${escapeHtml(x.date)}</td><td>${escapeHtml(day)}</td><td>${escapeHtml(calendarLabel(String(x.record.type||'').toLowerCase()))}</td><td>${escapeHtml(x.record.note||'')}</td></tr>`;});
  html += '</tbody></table></div>';
  wrap.innerHTML=html;
  const summaryDateInput = document.getElementById('attendanceSummaryDate');
  if (summaryDateInput) installAttendanceDateNavigator('attendanceSummaryDate', renderAttendanceSummary);
  const printBtn=document.getElementById('printAttendanceSummaryBtn');
  if(printBtn) printBtn.addEventListener('click', printAttendanceSummary);
  const pdfBtn=document.getElementById('pdfAttendanceSummaryBtn');
  if(pdfBtn) pdfBtn.addEventListener('click', downloadAttendanceSummaryPdf);
}

function buildAttendancePrintHost() {
  const host = document.createElement('div');
  host.className = 'attendance-print-host';
  host.innerHTML = attendanceSummaryPrintHtml();
  document.body.appendChild(host);
  return host;
}


async function downloadAttendancePrintLayoutPdf(options) {
  const opts = options || {};
  const button = opts.button || null;
  const originalText = button ? button.textContent : '';
  let host = null;

  if (button) {
    button.disabled = true;
    button.textContent = 'Preparing Report…';
  }

  try {
    const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
    if(!window.jspdf?.jsPDF||typeof window.html2canvas!=='function')await window.SchoolHubLibraries.loadPdf();
    if(!isCurrentSession(token,uid,school))return;
    if (!window.jspdf || !window.jspdf.jsPDF) {
      throw new Error('PDF library is not available. Please refresh SchoolHub and try again.');
    }
    if (typeof window.html2canvas !== 'function') {
      throw new Error('PDF rendering tools are not available. Please refresh SchoolHub and try again.');
    }
    if (typeof opts.buildHost !== 'function') {
      throw new Error('Report layout is unavailable.');
    }

    // Reuse the exact DOM used by the Print command. This keeps Print and
    // Download Report visually identical and prevents the two layouts drifting.
    host = opts.buildHost();
    host.classList.add('attendance-pdf-capture-host');

    // Give web fonts/layout a moment to settle before capturing.
    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch (e) {}
    }
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));

    const canvas = await window.html2canvas(host, {
      backgroundColor: '#ffffff',
      scale: 2,
      useCORS: true,
      logging: false,
      windowWidth: 1100,
      scrollX: 0,
      scrollY: 0
    });

    const JsPDF = window.jspdf.jsPDF;
    const doc = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 8;
    const printableW = pageW - margin * 2;
    const printableH = pageH - margin * 2;

    const imgW = printableW;
    const imgH = canvas.height * imgW / canvas.width;
    const pageCanvasPx = Math.max(1, Math.floor(canvas.width * printableH / printableW));
    const totalPages = Math.max(1, Math.ceil(canvas.height / pageCanvasPx));

    for (let page = 0; page < totalPages; page++) {
      const sourceY = page * pageCanvasPx;
      const sourceH = Math.min(pageCanvasPx, canvas.height - sourceY);
      const slice = document.createElement('canvas');
      slice.width = canvas.width;
      slice.height = sourceH;
      const ctx = slice.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, slice.width, slice.height);
      ctx.drawImage(canvas, 0, sourceY, canvas.width, sourceH, 0, 0, canvas.width, sourceH);

      if (page > 0) doc.addPage();
      const sliceH = sourceH * imgW / canvas.width;
      doc.addImage(slice.toDataURL('image/jpeg', 0.96), 'JPEG', margin, margin, imgW, sliceH, undefined, 'FAST');
    }

    const filename = String(opts.filename || 'Attendance_Report.pdf')
      .replace(/[\\/:*?"<>|]+/g, '_');
    doc.save(filename);
  } catch (e) {
    console.error('Attendance PDF generation failed:', e);
    alert(e && e.message ? e.message : 'Unable to create the PDF. Please try again.');
  } finally {
    if (host && host.parentNode) host.parentNode.removeChild(host);
    if (button) {
      button.disabled = false;
      button.textContent = originalText || 'Download Report';
    }
  }
}

function printAttendanceSummary() {
  printAttendanceHost(buildAttendancePrintHost());
}

async function downloadAttendanceSummaryPdf() {
  const button = document.getElementById('pdfAttendanceSummaryBtn');
  const settings = DB.get(KEYS.settings, {});
  const term = String(settings.currentTerm || 'Term 1');
  const year = String(settings.currentYear || '');
  const safe = `${term}_${year}`.replace(/[^a-z0-9_]+/gi, '_').replace(/^_+|_+$/g, '');
  return downloadAttendancePrintLayoutPdf({
    button,
    buildHost: buildAttendancePrintHost,
    filename: `Attendance_Summary_${safe || 'Report'}.pdf`
  });
}

function refreshAttendanceAfterCalendarChange() {
  const settings = DB.get(KEYS.settings, {});
  settings.attendanceOutOf = String(calculateTimesOpen(settings.currentTerm, settings.currentYear) || '');
  DB.set(KEYS.settings, settings);
  const active = document.querySelector('#attendanceModeBar .attendance-mode.active');
  setAttendanceMode((active && active.dataset.mode) || 'students');
  loadSettingsForm();
}

function shiftAttendanceDate(inputId, direction, render) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const settings = DB.get(KEYS.settings, {});
  const range = getTermDates(settings.currentTerm, settings.currentYear);
  const dates = range ? attendanceOpenDates(settings.currentTerm, settings.currentYear, range.end) : [];
  const current = attendanceSelectedOpenDate(input);
  const index = dates.indexOf(current) + direction;
  if (index < 0 || index >= dates.length) return;
  input.value = dates[index];
  render();
}

function updateAttendanceDateNavigator(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return '';
  const date = attendanceSelectedOpenDate(input);
  const settings = DB.get(KEYS.settings, {});
  const range = getTermDates(settings.currentTerm, settings.currentYear);
  const dates = range ? attendanceOpenDates(settings.currentTerm, settings.currentYear, range.end) : [];
  const index = dates.indexOf(date);
  const nav = input.closest('.attendance-date-navigator');
  if (nav) {
    nav.querySelector('[data-direction="-1"]').disabled = index <= 0;
    nav.querySelector('[data-direction="1"]').disabled = index < 0 || index >= dates.length - 1;
  }
  input.disabled = !date;
  return date;
}

function installAttendanceDateNavigator(inputId = 'attendanceDate', render = renderAttendanceForm) {
  const input = document.getElementById(inputId);
  if (!input || input.closest('.attendance-date-navigator')) return;
  const nav = document.createElement('div');
  nav.id = inputId + 'Navigator';
  nav.className = 'attendance-date-navigator';
  const prev = document.createElement('button'), next = document.createElement('button');
  for (const [button, direction, label, glyph] of [[prev,-1,'Previous open school day','‹'],[next,1,'Next open school day','›']]) {
    button.type = 'button'; button.className = 'btn-text'; button.dataset.direction = String(direction);
    button.id = inputId + (direction < 0 ? 'Previous' : 'Next');
    button.textContent = glyph; button.setAttribute('aria-label', label); button.title = label;
    button.addEventListener('click', () => shiftAttendanceDate(inputId, direction, render));
  }
  input.parentNode.insertBefore(nav, input);
  nav.append(prev, input, next);
  input.addEventListener('change', () => { updateAttendanceDateNavigator(inputId); render(); });
  updateAttendanceDateNavigator(inputId);
}

installAttendanceDateNavigator();
installAttendanceDateNavigator('teacherAttendanceDate', renderTeacherAttendanceForm);
installAttendanceDateNavigator('nonTeachingAttendanceDate', renderNonTeachingAttendanceForm);

document.getElementById('attendanceClassSelect').addEventListener('change', renderAttendanceForm);
document.querySelectorAll('#attendanceModeBar .attendance-mode').forEach(btn => btn.addEventListener('click', () => setAttendanceMode(btn.dataset.mode)));

document.getElementById('saveAttendanceBtn').addEventListener('click', () => {
  if (typeof canSaveLiveAttendance === 'function' && !canSaveLiveAttendance()) return;
  const classId = document.getElementById('attendanceClassSelect').value;
  if (!classId || !requireClassAccess(classId)) return;
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) { alert('Set the current Term and Academic Year in Setup first.'); return; }
  const date = document.getElementById('attendanceDate').value;
  if (!date) { alert('Select an attendance date.'); return; }
  if (attendanceWriteDayType(settings.currentTerm, settings.currentYear, date) !== 'open') { alert('Choose an open school day within the current term.'); return; }
  const statuses = {};
  document.querySelectorAll('#attendanceFormWrap .attendance-status').forEach(select => { if (select.value) statuses[select.dataset.student] = select.value; });
  const key = attendanceKey(classId, settings.currentTerm, settings.currentYear, date);
  const all = DB.get(KEYS.attendance, {});
  const prior=all[key] || {};
  const clearing = !Object.keys(statuses).length;
  if (clearing && !attendanceRecordHasMarks(all[key])) { alert('Mark at least one student before saving attendance for this date.'); return; }
  if (clearing && !confirm('Clear all saved student attendance marks for this date? This day will no longer count as recorded.')) return;
  if (!prepareAttendanceCorrection(KEYS.attendance,key,prior,statuses,'studentAttendanceCorrectionReason')) return;
  all[key] = { classId, term: settings.currentTerm, year: settings.currentYear, date, entries: statuses };
  DB.set(KEYS.attendance, all);
  document.getElementById('studentAttendanceCorrectionReason').value='';
  auditAction('update', 'studentAttendance', key, `${clearing ? 'Cleared' : 'Saved'} student attendance for ${date} · ${settings.currentTerm} ${settings.currentYear}`);
  renderAttendanceForm();
  alert(clearing ? 'Student attendance cleared on this device. Check Sync Center for cloud confirmation.' : 'Student attendance saved on this device. Check Sync Center for cloud confirmation. Report-card attendance totals use the saved registers.');
});

document.getElementById('saveTeacherAttendanceBtn').addEventListener('click', () => {
  if(window.canSaveLiveTeacherAttendance&&!window.canSaveLiveTeacherAttendance())return;
  if (!canMarkStaffAttendance()) { alert('Ask the Head Teacher for staff attendance access.'); return; }
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) { alert('Set the current Term and Academic Year in Setup first.'); return; }
  const date = document.getElementById('teacherAttendanceDate').value;
  if (!date) { alert('Select a teacher attendance date.'); return; }
  if (attendanceWriteDayType(settings.currentTerm, settings.currentYear, date) !== 'open') { alert('Choose an open school day within the current term.'); return; }
  const entries = {};
  document.querySelectorAll('#teacherAttendanceFormWrap .teacher-attendance-status').forEach(select => { if (select.value) entries[select.dataset.staff] = select.value; });
  if(Object.values(entries).includes('S')&&!['include','exclude'].includes(settings.teacherStrikeRatioPolicy)){alert('Save the strike ratio policy before recording On Strike.');return;}
  const key = teacherAttendanceKey(settings.currentTerm, settings.currentYear, date);
  const all = DB.get(KEYS.teacherAttendance, {});
  const prior=all[key] || {};
  const clearing = !Object.keys(entries).length;
  if (clearing && !attendanceRecordHasMarks(all[key], true)) { alert('Mark at least one teacher before saving attendance for this date.'); return; }
  if (clearing && !confirm('Clear all saved teacher attendance marks for this date? This day will no longer count as recorded.')) return;
  if (!prepareAttendanceCorrection(KEYS.teacherAttendance,key,prior,entries,'teacherAttendanceCorrectionReason')) return;
  all[key] = { term: settings.currentTerm, year: settings.currentYear, date, entries };
  DB.set(KEYS.teacherAttendance, all);
  document.getElementById('teacherAttendanceCorrectionReason').value='';
  auditAction('update', 'teacherAttendance', key, `${clearing ? 'Cleared' : 'Saved'} teacher attendance for ${date} · ${settings.currentTerm} ${settings.currentYear}`);
  renderTeacherAttendanceForm();
  alert(clearing ? 'Teacher attendance cleared on this device. Check Sync Center for cloud confirmation.' : 'Teacher attendance saved on this device. Check Sync Center for cloud confirmation.');
});

document.getElementById('saveNonTeachingAttendanceBtn').addEventListener('click', () => {
  if (window.canSaveLiveTeacherAttendance && !window.canSaveLiveTeacherAttendance()) return;
  if (!canMarkStaffAttendance()) { alert('Ask the Head Teacher for staff attendance access.'); return; }
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) { alert('Set the current Term and Academic Year in Setup first.'); return; }
  const date = document.getElementById('nonTeachingAttendanceDate').value;
  if (!date) { alert('Select a Support Staff attendance date.'); return; }
  if (attendanceWriteDayType(settings.currentTerm, settings.currentYear, date) !== 'open') { alert('Choose an open school day within the current term.'); return; }
  const eligible = new Set(DB.get(KEYS.staff, []).filter(isNonTeachingStaffRecord).map(person => String(person.id)));
  const entries = {};
  document.querySelectorAll('#nonTeachingAttendanceFormWrap .non-teaching-attendance-status').forEach(select => {
    if (select.value && eligible.has(select.dataset.staff)) entries[select.dataset.staff] = select.value;
  });
  const key = nonTeachingAttendanceKey(settings.currentTerm, settings.currentYear, date);
  const all = DB.get(KEYS.teacherAttendance, {});
  const prior=all[key] || {};
  const clearing = !Object.keys(entries).length;
  if (clearing && !attendanceRecordHasMarks(all[key], true)) { alert('Mark at least one Support Staff member before saving attendance for this date.'); return; }
  if (clearing && !confirm('Clear all saved Support Staff attendance marks for this date? This day will no longer count as recorded.')) return;
  if (!prepareAttendanceCorrection(KEYS.teacherAttendance,key,prior,entries,'nonTeachingAttendanceCorrectionReason')) return;
  all[key] = {register:'nonTeaching', term:settings.currentTerm, year:settings.currentYear, date, entries};
  DB.set(KEYS.teacherAttendance, all);
  document.getElementById('nonTeachingAttendanceCorrectionReason').value='';
  auditAction('update', 'nonTeachingAttendance', key, `${clearing ? 'Cleared' : 'Saved'} Support Staff attendance for ${date} · ${settings.currentTerm} ${settings.currentYear}`);
  renderNonTeachingAttendanceForm();
  alert(clearing ? 'Support Staff attendance cleared on this device. Check Sync Center for cloud confirmation.' : 'Support Staff attendance saved on this device. Check Sync Center for cloud confirmation. Teacher attendance ratios are unchanged.');
});

/* ---------- Grades entry (Class Score /60 + Exam Score /100 per subject) ---------- */
function renderGradesClassSelect() {
  const sel = document.getElementById('gradesClassSelect');
  fillClassSelect(sel);
  renderGradesTable();
}

function renderGradesTable() {
  const classId = document.getElementById('gradesClassSelect').value;
  if (classId && !canAccessClass(classId)) { document.getElementById('gradesTableWrap').innerHTML = '<p class="empty">You do not have access to this class.</p>'; return; }
  const wrap = document.getElementById('gradesTableWrap');
  if (!classId) { wrap.innerHTML = '<p class="empty">Add a class first.</p>'; return; }
  const students = getAccessibleStudents().filter(s => s.classId === classId);
  const subjects = subjectsForClass(classId);
  if (!students.length || !subjects.length) {
    wrap.innerHTML = '<p class="empty">Add students and subjects first.</p>';
    return;
  }
  const settings = DB.get(KEYS.settings, {});
  const simple = settings.reportLayout === 'simple';
  const key = gradeKey(classId, settings.currentTerm, settings.currentYear);
  const allGrades = DB.get(KEYS.grades, {});
  const classGrades = allGrades[key] || {};

  let html = '';
  if (simple) {
    html += '<p class="hint">Simple layout is active — Class Score is hidden and not used. Enter Exam Score only.</p>';
  }
  const scoreColumns = subjects.length * (simple ? 1 : 2);
  html += `<div class="table-scroll" role="region" aria-label="Grade entry, scroll sideways for more subjects" tabindex="0"><table class="grades-table" style="--grade-score-total:${scoreColumns * 96}px"><colgroup><col class="grade-name-column">${'<col>'.repeat(scoreColumns)}</colgroup><thead>`;
  html += '<tr><th class="name-col" rowspan="2">Student</th>';
  subjects.forEach(sub => { html += `<th colspan="${simple ? 1 : 2}">${escapeHtml(sub.name)}</th>`; });
  html += '</tr><tr>';
  subjects.forEach(() => {
    html += simple ? '<th class="sub-col">Exam /100</th>' : '<th class="sub-col">Class /60</th><th class="sub-col">Exam /100</th>';
  });
  html += '</tr></thead><tbody>';
  students.forEach(st => {
    html += `<tr><td class="name-col">${escapeHtml(st.name)}</td>`;
    subjects.forEach(sub => {
      const entry = classGrades[st.id] && classGrades[st.id][sub.id];
      const eVal = entry && entry.e !== undefined ? entry.e : '';
      if (!simple) {
        const cVal = entry && entry.c !== undefined ? entry.c : '';
        html += `<td><input type="number" min="0" max="60" inputmode="numeric" data-student="${st.id}" data-subject="${sub.id}" data-part="c" value="${cVal}"></td>`;
      }
      html += `<td><input type="number" min="0" max="100" inputmode="numeric" data-student="${st.id}" data-subject="${sub.id}" data-part="e" value="${eVal}"></td>`;
    });
    html += '</tr>';
  });
  html += '</tbody></table></div>';
  wrap.innerHTML = html;

  // Live-clamp so an out-of-range value never sits waiting to be saved.
  wrap.querySelectorAll('input[type="number"]').forEach(input => {
    const max = input.dataset.part === 'c' ? 60 : 100;
    input.addEventListener('input', () => {
      const clamped = clampScore(input.value, max);
      if (String(clamped) !== input.value) input.value = clamped;
    });
    input.addEventListener('blur', () => {
      input.value = clampScore(input.value, max);
    });
  });
  if (typeof captureLiveGradeBaseline === 'function') captureLiveGradeBaseline();
}

document.getElementById('gradesClassSelect').addEventListener('change', renderGradesTable);

document.getElementById('saveGradesBtn').addEventListener('click', () => {
  if (typeof canSaveLiveGrades === 'function' && !canSaveLiveGrades()) return;
  const classId = document.getElementById('gradesClassSelect').value;
  if (!classId) return;
  if (!requireClassAccess(classId)) return;
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) {
    alert('Set the current Term and Academic Year in Setup first.');
    return;
  }
  const key = gradeKey(classId, settings.currentTerm, settings.currentYear);
  const allGrades = DB.get(KEYS.grades, {});
  const classGrades = allGrades[key] || {};
  document.querySelectorAll('#gradesTableWrap input').forEach(input => {
    const studentId = input.dataset.student;
    const subjectId = input.dataset.subject;
    const part = input.dataset.part;
    const max = part === 'c' ? 60 : 100;
    const clamped = clampScore(input.value, max);
    if (!classGrades[studentId]) classGrades[studentId] = {};
    if (!classGrades[studentId][subjectId]) classGrades[studentId][subjectId] = {};
    if (clamped === '') {
      delete classGrades[studentId][subjectId][part];
      if (!subjectEntryHasScore(classGrades[studentId][subjectId])) delete classGrades[studentId][subjectId];
      if (!Object.keys(classGrades[studentId]).length) delete classGrades[studentId];
    } else {
      classGrades[studentId][subjectId][part] = clamped;
    }
  });
  allGrades[key] = classGrades;
  DB.set(KEYS.grades, allGrades);
  if (typeof captureLiveGradeBaseline === 'function') captureLiveGradeBaseline();
  auditAction('update', 'grades', key, `Saved grades for ${settings.currentTerm}, ${settings.currentYear}`);
  alert('Grades saved.');
});

/* ---------- Bulk Grade (Excel export/import for offline entry) ---------- */
function subjectColumnHeaders(sub, simple) {
  return simple ? [`${sub.name} - Exam (100)`] : [`${sub.name} - Class (60)`, `${sub.name} - Exam (100)`];
}

document.getElementById('exportGradesXlsxBtn').addEventListener('click', async () => {
  const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
  try { if(typeof XLSX==='undefined')await window.SchoolHubLibraries.loadXlsx(); }
  catch(error){ alert('Could not open spreadsheet tools: ' + error.message); return; }
  if(!isCurrentSession(token,uid,school))return;
  const classId = document.getElementById('gradesClassSelect').value;
  if (!classId) { alert('Add a class first.'); return; }
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) {
    alert('Set the current Term and Academic Year in Setup first.');
    return;
  }
  const simple = settings.reportLayout === 'simple';
  const students = getAccessibleStudents().filter(s => s.classId === classId);
  const subjects = subjectsForClass(classId);
  if (!students.length || !subjects.length) { alert('Add students and subjects first.'); return; }
  const key = gradeKey(classId, settings.currentTerm, settings.currentYear);
  const classGrades = DB.get(KEYS.grades, {})[key] || {};

  const header = ['Student Name', 'Student ID'];
  subjects.forEach(sub => header.push(...subjectColumnHeaders(sub, simple)));

  const rows = [header];
  students.forEach(st => {
    const row = [st.name, st.admissionId || ''];
    subjects.forEach(sub => {
      const entry = classGrades[st.id] && classGrades[st.id][sub.id];
      if (simple) {
        row.push(entry && entry.e !== undefined ? entry.e : '');
      } else {
        row.push(entry && entry.c !== undefined ? entry.c : '', entry && entry.e !== undefined ? entry.e : '');
      }
    });
    rows.push(row);
  });

  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Grades');
  const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);
  const namePart = (classInfo ? classInfo.name : 'class').replace(/[^a-z0-9]+/gi, '_');
  const termPart = (settings.currentTerm || '').replace(/[^a-z0-9]+/gi, '_');
  const yearPart = (settings.currentYear || '').replace(/[^a-z0-9]+/gi, '_');
  XLSX.writeFile(wb, `${namePart}_${termPart}_${yearPart}_grades.xlsx`);
});

document.getElementById('importGradesXlsxInput').addEventListener('change', async e => {
  const file = e.target.files[0];
  if (!file) return;
  const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
  try { if(typeof XLSX==='undefined')await window.SchoolHubLibraries.loadXlsx(); }
  catch(error){ alert('Could not open spreadsheet tools: ' + error.message); e.target.value=''; return; }
  if(!isCurrentSession(token,uid,school)){e.target.value='';return;}
  const classId = document.getElementById('gradesClassSelect').value;
  if (!classId) { alert('Select a class first.'); e.target.value = ''; return; }
  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) {
    alert('Set the current Term and Academic Year in Setup first.');
    e.target.value = '';
    return;
  }
  const simple = settings.reportLayout === 'simple';

  const reader = new FileReader();
  reader.onload = evt => {
    if(!isCurrentSession(token,uid,school)){e.target.value='';return;}
    let workbook;
    try {
      const data = new Uint8Array(evt.target.result);
      workbook = XLSX.read(data, { type: 'array' });
    } catch (err) {
      alert('Could not read that file. Make sure it is a .xlsx, .xls or .csv file.');
      e.target.value = '';
      return;
    }
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    if (!rows.length) { alert('That file has no data.'); e.target.value = ''; return; }

    const header = rows[0].map(h => String(h).trim());
    const nameIdx = header.indexOf('Student Name');
    const idIdx = header.indexOf('Student ID');
    if (nameIdx === -1) {
      alert('That file does not look like an exported grade sheet (missing "Student Name" column).');
      e.target.value = '';
      return;
    }

    const subjects = subjectsForClass(classId);
    const subjectCols = subjects.map(sub => simple
      ? { subject: sub, eIdx: header.indexOf(`${sub.name} - Exam (100)`) }
      : {
          subject: sub,
          cIdx: header.indexOf(`${sub.name} - Class (60)`),
          eIdx: header.indexOf(`${sub.name} - Exam (100)`)
        });

    const students = getAccessibleStudents().filter(s => s.classId === classId);
    const byId = {}, byName = {};
    students.forEach(s => {
      if (s.admissionId) byId[s.admissionId.trim().toLowerCase()] = s;
      byName[s.name.trim().toLowerCase()] = s;
    });

    const ok = confirm(`This will replace scores for your assigned subjects for matched pupils in this class, ${settings.currentTerm} ${settings.currentYear}, with what's in the file. Continue?`);
    if (!ok) { e.target.value = ''; return; }

    const key = gradeKey(classId, settings.currentTerm, settings.currentYear);
    const allGrades = DB.get(KEYS.grades, {});
    const classGrades = JSON.parse(JSON.stringify(allGrades[key]||{}));
    let matched = 0, skipped = 0;

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!row || !row.length) continue;
      const rowId = idIdx !== -1 ? String(row[idIdx] || '').trim().toLowerCase() : '';
      const rowName = String(row[nameIdx] || '').trim().toLowerCase();
      if (!rowName && !rowId) continue;
      const student = (rowId && byId[rowId]) || byName[rowName];
      if (!student) { skipped++; continue; }
      matched++;
      classGrades[student.id] = {...(classGrades[student.id]||{})};
      subjects.forEach(sub=>delete classGrades[student.id][sub.id]);
      subjectCols.forEach(sc => {
        const entry = {};
        if (!simple && sc.cIdx !== -1) {
          const c = clampScore(row[sc.cIdx], 60);
          if (c !== '') entry.c = c;
        }
        if (sc.eIdx !== -1) {
          const ev = clampScore(row[sc.eIdx], 100);
          if (ev !== '') entry.e = ev;
        }
        if (Object.keys(entry).length) classGrades[student.id][sc.subject.id] = entry;
      });
    }

    if(!isCurrentSession(token,uid,school)){e.target.value='';return;}
    allGrades[key] = classGrades;
    DB.set(KEYS.grades, allGrades);
    renderGradesTable();
    alert(`Import complete. ${matched} student(s) updated${skipped ? `, ${skipped} row(s) skipped (no matching student)` : ''}.`);
    e.target.value = '';
  };
  reader.readAsArrayBuffer(file);
});

/* ---------- Remarks Comment Bank ---------- */
// Source: Polished Report Card Comment Bank supplied for SchoolHub remarks dropdowns.
const REMARK_COMMENT_BANK = {
  conduct: ["Respectful", "Humble", "Calm", "Approachable", "Kind", "Caring", "Sociable", "Friendly", "Quiet", "Responsible", "Reliable", "Dependable", "Polite", "Courteous", "Obedient", "Cooperative", "Helpful", "Thoughtful", "Patient", "Attentive", "Composed", "Gentle", "Cheerful", "Active", "Proactive", "Resourceful", "Dedicated", "Serious", "Punctual", "Regular in attendance", "Neat", "Well-mannered", "Well-behaved", "Confident", "Considerate", "Leadership qualities", "Works well with classmates", "Follows classroom routines", "Participates in classroom activities", "Participates in class discussions", "Works independently", "Works cooperatively with peers", "Reads well", "Shows good manners and positive social behaviour", "Respectful and obedient", "Calm and respectful", "Calm and quiet", "Humble and respectful", "Respectful and hardworking", "Friendly and sociable", "Calm and approachable", "Calm and obedient", "Calm and hardworking", "Quiet and respectful", "Polite and respectful", "Responsible and dependable", "Punctual and respectful", "Regular and respectful", "Regular and punctual", "Active and sociable", "Approachable and respectful", "Helpful and hardworking", "Hardworking and caring", "Good team player", "Shows improvement", "Shows strong effort and persistence", "Shows enthusiasm for learning", "Eager to learn and explore new ideas", "Accepts challenges positively", "Shows good leadership skills", "Has good comprehension", "Has legible handwriting", "Needs to improve concentration", "Needs encouragement to build confidence", "Needs consistent support to improve", "Needs to be more punctual", "Needs to attend school regularly", "Needs to be more attentive in class", "Can improve with guidance", "Talkative", "Loud", "Noisy", "Playful", "Shy", "Reserved", "Quick-tempered", "Easily distracted", "Inattentive", "Passive in class", "Lazy", "Truant", "Frequently late to school", "Not regular in attendance", "Needs to improve behaviour", "Needs to be more serious", "Needs to participate more actively", "Needs to learn to work with others", "Needs close guidance and support", "Needs to avoid disturbing others"],
  attitude: ["Hardworking", "Serious", "Calm", "Humble", "Respectful", "Polite", "Obedient", "Responsible", "Dependable", "Diligent", "Dedicated", "Studious", "Persistent", "Resilient", "Patient", "Kind", "Friendly", "Cooperative", "Helpful", "Honest", "Communicative", "Interactive", "Cordial", "Creative", "Confident", "Proactive", "Thoughtful", "Considerate", "Brave", "Lively", "Enthusiastic", "Attentive", "Composed", "Self-motivated", "Works independently", "Works well with peers", "Works carefully and neatly", "Checks work before submission", "Listens to feedback", "Accepts advice positively", "Takes ownership of learning", "Shows enthusiasm for learning", "Eager to learn and participate", "Participates actively in class", "Contributes to discussions", "Shows leadership skills", "Shows commitment to studies", "Maintains a positive attitude", "Makes a sincere effort", "Tries consistently despite challenges", "Shows potential for improvement", "Needs to be more serious", "Needs better concentration", "Needs more attention in class", "Needs more practice", "Needs additional support", "Needs guidance to follow instructions", "Needs encouragement to build confidence", "Needs better time management", "Needs to be more proactive", "Needs to participate more actively", "Needs to improve attendance", "Needs to improve punctuality", "Needs to work harder", "Needs extra support at home", "Needs closer supervision", "Slow in learning", "Slow in writing", "Lazy in studies", "Not serious in class", "Not attentive in class", "Easily distracted", "Loses focus easily", "Talkative in class", "Playful in class", "Passive in class", "Reluctant to participate", "Inactive in lessons", "Sleeps in class", "Truant", "Frequently late to school", "Needs to improve behaviour", "Needs to learn to work with others", "Needs support to catch up with peers"],
  interest: ["Reading", "Writing", "Spelling", "Mathematics", "Science", "Integrated Science", "Natural Science", "Environmental Studies", "English Language", "Ghanaian Language", "French", "Religious and Moral Education", "History", "Computing", "Literacy", "Numeracy", "Phonics", "Creative Arts", "Art and Design", "Drawing", "Colouring", "Crafts", "Music", "Singing", "Dancing", "Drumming", "Drama", "Sports", "Football", "Netball", "Handball", "Volleyball", "Athletics", "Games", "Outdoor activities", "Indoor activities", "Social activities", "Group work", "Group assignments", "Peer teaching", "Leadership", "Volunteering", "Storytelling", "Creative writing", "Calculation", "Comprehension", "Making friends", "Gardening", "Cooking", "Cleaning", "Sweeping", "Woodwork", "Trading", "Repairs", "Fashion", "Modelling", "Cultural activities", "Prayer", "Shows interest in all subjects", "Shows keen interest in academic work", "Shows interest in Mathematics", "Shows interest in Science", "Shows interest in creativity", "Shows strong understanding of subjects", "Shows great creativity", "Enjoys reading", "Enjoys sports", "Enjoys music and dance", "Enjoys outdoor activities", "Enjoys group activities", "Enjoys educational games", "Interested in social activities", "Interested in reading and writing", "Interested in sports and arts", "Interested in music and sports", "Interested in reading and mathematics", "Interested in reading and science", "Interested in drawing and colouring", "Interested in football and artwork", "Interested in dancing and singing", "Interested in games and reading", "Interested in group learning", "Shows improvement", "Needs encouragement to develop interests", "Needs to show more interest in learning"],
  comment: ["Keep it up.", "Well done. Keep it up.", "Good performance. Keep it up.", "Excellent performance. Keep it up.", "Excellent progress. Keep it up.", "Splendid performance. Keep it up.", "Impressive performance. Keep it up.", "Outstanding effort and progress. Keep it up.", "Great work. Keep it up.", "Great work. Continue working hard.", "Keep working hard.", "Continue learning and improving.", "Keep aiming for excellence.", "You have the potential to do better.", "Can do better.", "Could do better. Keep working hard.", "There is room for improvement.", "More room for improvement. Keep working hard.", "Shows good progress.", "Shows steady improvement.", "Has improved. Keep it up.", "Has made good progress.", "Making good progress. Keep it up.", "Excellent effort.", "Good effort. Continue working hard.", "Shows enthusiasm for learning.", "Shows a positive attitude towards learning.", "Excellent participation in class.", "Shows good leadership qualities.", "Hardworking and sincere.", "A pleasant student to have in class.", "A well-rounded student with good potential.", "Works carefully and neatly.", "Needs to be more serious with studies.", "Needs to work harder.", "Needs to improve concentration in class.", "Needs to pay more attention in class.", "Needs to improve time management.", "Needs to improve punctuality.", "Needs to attend school regularly.", "Needs to study more at home.", "Needs more practice and revision.", "Needs additional support at home.", "Needs close supervision and encouragement at home.", "Needs extra tuition and support.", "Needs special attention at home.", "Needs help to improve reading.", "Needs help to improve handwriting.", "Needs help with English composition.", "Needs to improve spelling and handwriting.", "Needs to work on basic concepts.", "Needs to follow instructions carefully.", "Needs to be more cooperative in group work.", "Needs to learn to work well with others.", "Needs to change negative behaviour.", "Needs to stop playing and concentrate on learning.", "Needs to be more punctual and regular at school.", "Be more serious and work harder next term.", "Be more serious and attend school regularly.", "Be more serious and attend school on time.", "Study hard and continue improving.", "Revise regularly and work consistently.", "With consistent effort and guidance, improvement is possible.", "With regular support, the pupil can achieve better results.", "Can achieve better results with improved focus.", "Continue working hard and maintain the positive attitude.", "Keep improving and strive for excellence.", "Excellent. Continue the good work.", "Very good performance. Keep it up.", "Satisfactory performance. There is room for improvement.", "Needs to put in more effort.", "Needs to sit up and concentrate more.", "Needs to take studies more seriously.", "Needs more attention in class and at home.", "Needs continuous support to improve performance."]
};

const KG_OBSERVATION_BANK = {
  communication: [
    'Expresses ideas clearly during conversations.',
    'Listens to stories and answers simple questions.',
    'Uses new words to describe familiar activities.',
    'Shares needs and feelings using words or gestures.',
    'Shares ideas when given a gentle prompt.',
    'Names familiar objects and explains their uses.',
    'Follows simple spoken instructions.',
    'Retells part of a familiar story in own words.',
    'Speaks clearly enough to be understood by classmates.',
    'Uses words or gestures to ask questions and seek help.'
  ],
  participation: [
    'Joins group activities willingly.',
    'Takes turns and shares materials with peers.',
    'Participates in songs, games and stories.',
    'Shows interest in trying new activities.',
    'Joins activities with encouragement.',
    'Contributes ideas during circle time.',
    'Works with a partner during play and learning.',
    'Stays engaged during short group tasks.',
    'Volunteers to demonstrate a familiar activity.',
    'Is beginning to take turns during group play.'
  ],
  independence: [
    'Manages belongings and follows daily routines independently.',
    'Chooses activities and begins with little help.',
    'Completes familiar tasks with minimal support.',
    'Asks for help when a task is difficult.',
    'Is gaining confidence with daily routines.',
    'Puts learning materials away after use.',
    'Follows classroom routines with little prompting.',
    'Attempts new tasks before asking for help.',
    'Moves between activities with growing confidence.',
    'Needs reminders to care for personal belongings.'
  ]
};

function kgObservationField(area, label, value) {
  return `<label class="kg-observation-item">${label}
    <select class="rm-observation-${area}" aria-label="${label} observation">
      ${remarksSelectOptions(KG_OBSERVATION_BANK[area], value)}
    </select>
  </label>`;
}

function normalizeRemarkChoice(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/[.\u3002]+$/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function remarksSelectOptions(items, current) {
  const value = current == null ? '' : String(current).trim();
  let html = '<option value=\"\">Select an option...</option>';
  const normalizedCurrent = normalizeRemarkChoice(value);
  const matchedItem = value ? items.find(item => normalizeRemarkChoice(item) === normalizedCurrent) : null;

  // If an existing saved remark differs only by punctuation/case/spacing from
  // a bank option (e.g. “Keep it up” vs “Keep it up.”), use the bank option
  // directly. This avoids showing a misleading duplicate “Current:” entry.
  if (value && !matchedItem) {
    html += `<option value=\"${escapeHtml(value)}\" selected>${escapeHtml(value)}</option>`;
  }

  items.forEach(item => {
    const selected = matchedItem ? item === matchedItem : item === value;
    html += `<option value=\"${escapeHtml(item)}\"${selected ? ' selected' : ''}>${escapeHtml(item)}</option>`;
  });
  return html;
}

/* ---------- Remarks: one student at a time ---------- */
const remarksState = {
  classId: '',
  students: [],
  index: 0,
  filter: ''
};

function remarksCurrentStudent() {
  return remarksState.students[remarksState.index] || null;
}

function remarksStudentComplete(studentId, classRemarks, earlyYears = false) {
  const r = (classRemarks && classRemarks[studentId]) || {};
  if (earlyYears) return ['communication', 'participation', 'independence'].some(area => String(r.observations?.[area] || '').trim());
  return [r.conduct, r.attitude, r.interest, r.comment].every(v => String(v || '').trim() !== '');
}

function updateRemarksStudentSelect() {
  const sel = document.getElementById('remarksStudentSelect');
  const search = document.getElementById('remarksStudentSearch');
  if (!sel) return;

  const filter = String(search ? search.value : remarksState.filter || '').trim().toLowerCase();
  remarksState.filter = filter;

  const current = remarksCurrentStudent();
  const matches = remarksState.students.filter(st => {
    if (!filter) return true;
    return String(st.name || '').toLowerCase().includes(filter) || String(st.id || '').toLowerCase().includes(filter);
  });

  sel.innerHTML = matches.map(st => {
    const originalIndex = remarksState.students.findIndex(x => x.id === st.id);
    return `<option value="${escapeHtml(st.id)}"${current && current.id === st.id ? ' selected' : ''}>${String(originalIndex + 1).padStart(2, '0')} · ${escapeHtml(st.name || 'Unnamed student')}</option>`;
  }).join('');

  if (current && !matches.some(st => st.id === current.id) && matches.length) {
    remarksState.index = remarksState.students.findIndex(st => st.id === matches[0].id);
    sel.value = matches[0].id;
    renderRemarksForm();
  }
}

function renderRemarksClassSelect() {
  const sel = document.getElementById('remarksClassSelect');
  fillClassSelect(sel);
  [...sel.options].forEach(option=>{if(option.value&&!canPrintClassReports(option.value))option.remove();});
  const savedClass = sel.value;
  remarksState.classId = savedClass || '';
  remarksState.index = 0;
  remarksState.filter = '';
  const search = document.getElementById('remarksStudentSearch');
  if (search) search.value = '';
  renderRemarksForm();
}

function renderRemarksForm() {
  const classId = document.getElementById('remarksClassSelect').value;
  const wrap = document.getElementById('remarksFormWrap');
  const toolbar = document.getElementById('remarksStudentToolbar');
  const search = document.getElementById('remarksStudentSearch');
  const progress = document.getElementById('remarksProgress');
  const prevBtn = document.getElementById('remarksPrevBtn');
  const nextBtn = document.getElementById('remarksNextBtn');
  const saveBtn = document.getElementById('saveRemarksBtn');
  const saveNextBtn = document.getElementById('saveNextRemarksBtn');

  if (classId && !canPrintClassReports(classId)) {
    remarksState.students = [];
    wrap.innerHTML = '<p class="empty">You do not have access to this class.</p>';
    if (toolbar) toolbar.classList.add('hidden');
    return;
  }
  if (!classId) {
    remarksState.students = [];
    wrap.innerHTML = '<p class="empty">Select an assigned form class. Ask the Head Teacher to assign class/form teacher responsibilities in Manage Teachers.</p>';
    if (toolbar) toolbar.classList.add('hidden');
    return;
  }

  const students = getAccessibleStudents().filter(s => s.classId === classId);
  remarksState.classId = classId;
  remarksState.students = students;
  if (remarksState.index >= students.length) remarksState.index = Math.max(0, students.length - 1);

  if (!students.length) {
    wrap.innerHTML = '<p class="empty">No students in this class.</p>';
    if (toolbar) toolbar.classList.add('hidden');
    return;
  }

  if (toolbar) toolbar.classList.remove('hidden');
  const settings = DB.get(KEYS.settings, {});
  const key = gradeKey(classId, settings.currentTerm, settings.currentYear);
  const allRemarks = DB.get(KEYS.remarks, {});
  const classRemarks = allRemarks[key] || {};
  const student = remarksCurrentStudent();
  const r = classRemarks[student.id] || {};
  const earlyYears = classSubjectSet(classId, settings.currentTerm, settings.currentYear).level === 'early-years';
  const observations = r.observations || {};

  updateRemarksStudentSelect();

  const completed = students.filter(st => remarksStudentComplete(st.id, classRemarks, earlyYears)).length;
  const progressLabel = document.getElementById('remarksProgressLabel');
  if (progressLabel) progressLabel.textContent = earlyYears ? 'Learners with observations' : 'Remarks completed';
  if (progress) progress.textContent = earlyYears ? `${completed} / ${students.length} with notes` : `${completed} / ${students.length} completed`;
  const counter = document.getElementById('remarksStudentCounter');
  if (counter) counter.textContent = `${remarksState.index + 1} / ${students.length}`;
  if (prevBtn) prevBtn.disabled = remarksState.index <= 0;
  if (nextBtn) nextBtn.disabled = remarksState.index >= students.length - 1;
  if (saveNextBtn) saveNextBtn.disabled = students.length < 2;
  if (search) search.value = remarksState.filter;

  wrap.innerHTML = `<div class="remarks-card remarks-card-single" data-student="${escapeHtml(student.id)}">
      <div class="remarks-student-heading">
        <h3>${escapeHtml(student.name)}</h3>
        <span class="remarks-student-position">${remarksState.index + 1} of ${students.length}</span>
      </div>
      <label>Attendance (days present)
        <input type="number" min="0" class="rm-attendance" value="${r.attendance !== undefined ? escapeHtml(r.attendance) : ''}">
      </label>
      <label>Promoted / Repeated to
        <input type="text" class="rm-promoted" placeholder="e.g. Basic Two (2)" value="${r.promoted ? escapeHtml(r.promoted) : ''}">
      </label>
      <label>Fees Due (GH¢)
        <input type="number" min="0" step="0.01" class="rm-fees" data-manual="${r.feesDue !== undefined ? escapeHtml(r.feesDue) : ''}" value="${r.feesDue !== undefined ? escapeHtml(r.feesDue) : ''}">
      </label>
      ${earlyYears ? '' : `<label>Conduct / Character
        <select class="rm-conduct" aria-label="Conduct / Character">
          ${remarksSelectOptions(REMARK_COMMENT_BANK.conduct, r.conduct)}
        </select>
      </label>
      <label>Attitude
        <select class="rm-attitude" aria-label="Attitude">
          ${remarksSelectOptions(REMARK_COMMENT_BANK.attitude, r.attitude)}
        </select>
      </label>
      <label>Interest
        <select class="rm-interest" aria-label="Interest">
          ${remarksSelectOptions(REMARK_COMMENT_BANK.interest, r.interest)}
        </select>
      </label>`}
      <label>Form Teacher's Comment
        <select class="rm-comment" aria-label="Form Teacher's Comment">
          ${remarksSelectOptions(REMARK_COMMENT_BANK.comment, r.comment)}
        </select>
      </label>
      ${earlyYears ? `<fieldset class="kg-observations">
        <legend>Nursery/KG observations</legend>
        <p class="hint">Optional: choose a comment for each area. The selected comments appear on the report card and in Parent Portal.</p>
        ${kgObservationField('communication', 'Communication', observations.communication)}
        ${kgObservationField('participation', 'Participation', observations.participation)}
        ${kgObservationField('independence', 'Independence', observations.independence)}
      </fieldset>` : ''}
    </div>`;
  refreshRemarksFeeBalance(student,classId,settings,wrap.querySelector('.remarks-card-single'));
}

function navigateRemarks(delta) {
  const nextIndex = remarksState.index + delta;
  if (nextIndex < 0 || nextIndex >= remarksState.students.length) return;
  remarksState.index = nextIndex;
  renderRemarksForm();
}

function selectRemarksStudent(studentId) {
  const idx = remarksState.students.findIndex(st => st.id === studentId);
  if (idx < 0) return;
  remarksState.index = idx;
  renderRemarksForm();
}

function saveCurrentRemarks(showAlert = true) {
  const classId = document.getElementById('remarksClassSelect').value;
  const card = document.querySelector('.remarks-card-single');
  const student = remarksCurrentStudent();
  if (!classId || !card || !student) return false;
  if (!requireClassAccess(classId) || !canPrintClassReports(classId)) return false;

  const settings = DB.get(KEYS.settings, {});
  if (!settings.currentTerm || !settings.currentYear) {
    alert('Set the current Term and Academic Year in Setup first.');
    return false;
  }

  const key = gradeKey(classId, settings.currentTerm, settings.currentYear);
  const allRemarks = DB.get(KEYS.remarks, {});
  const classRemarks = allRemarks[key] || {};
  const previous = classRemarks[student.id] || {};
  const earlyYears = classSubjectSet(classId, settings.currentTerm, settings.currentYear).level === 'early-years';
  classRemarks[student.id] = {
    ...previous,
    attendance: card.querySelector('.rm-attendance').value.trim(),
    promoted: card.querySelector('.rm-promoted').value.trim(),
    feesDue: card.querySelector('.rm-fees').readOnly ? (classRemarks[student.id]?.feesDue || '') : card.querySelector('.rm-fees').value.trim(),
    ...(!earlyYears ? {
      conduct: card.querySelector('.rm-conduct').value.trim(),
      attitude: card.querySelector('.rm-attitude').value.trim(),
      interest: card.querySelector('.rm-interest').value.trim()
    } : {}),
    comment: card.querySelector('.rm-comment').value.trim(),
    ...(earlyYears ? { observations: Object.fromEntries(['communication', 'participation', 'independence'].map(area => [area, card.querySelector(`.rm-observation-${area}`).value.trim().slice(0, 160)])) } : {})
  };
  allRemarks[key] = classRemarks;
  if(DB.set(KEYS.remarks, allRemarks)===false)return;
  if(typeof window!=='undefined')window.SchoolHubAutomaticSync?.saved('remarks');
  auditAction('update', 'remarks', `${key}__${student.id}`, `Saved remarks for ${student.name}, ${settings.currentTerm}, ${settings.currentYear}`);
  if (showAlert) alert(`Remarks saved for ${student.name}.`);
  return true;
}

document.getElementById('remarksClassSelect').addEventListener('change', () => {
  remarksState.index = 0;
  remarksState.filter = '';
  const search = document.getElementById('remarksStudentSearch');
  if (search) search.value = '';
  renderRemarksForm();
});

document.getElementById('remarksStudentSearch').addEventListener('input', updateRemarksStudentSelect);
document.getElementById('remarksStudentSelect').addEventListener('change', e => selectRemarksStudent(e.target.value));
document.getElementById('remarksPrevBtn').addEventListener('click', () => navigateRemarks(-1));
document.getElementById('remarksNextBtn').addEventListener('click', () => navigateRemarks(1));
document.getElementById('saveRemarksBtn').addEventListener('click', () => saveCurrentRemarks(true));
document.getElementById('saveNextRemarksBtn').addEventListener('click', () => {
  if (!saveCurrentRemarks(false)) return;
  if (remarksState.index < remarksState.students.length - 1) {
    remarksState.index += 1;
    renderRemarksForm();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
});

// Aggregate = sum of grades of the first 4 subjects (in the order
// subjects are listed) + the 2 best (lowest-numbered, i.e. best) grades
// among the remaining subjects. Lower aggregate is better; 6 is the
// best possible score. This mirrors standard BECE-style aggregate scoring.
function computeAggregate(entries, earlyYears = false, subjectCount = 4) {
  if (earlyYears) return subjectCount > 0 && entries.length === subjectCount ? entries.reduce((sum, entry) => sum + ('ABCDE'.indexOf(entry.grade) + 1), 0) : null;
  // Require six completed subjects before combining four core and two electives.
  if (entries.length < 6) return null;
  const core = entries.slice(0, 4);
  const electives = entries.slice(4);
  const coreSum = core.reduce((a, b) => a + b.grade, 0);
  const bestTwo = electives.slice().sort((a, b) => a.grade - b.grade).slice(0, 2);
  const bestTwoSum = bestTwo.reduce((a, b) => a + b.grade, 0);
  return coreSum + bestTwoSum;
}

/* ---------- Results computation ---------- */
function computeClassResults(classId, term, year) {
  const students = studentsForClassYear(classId, year);
  const subjects = reportSubjectsForClass(classId, term, year);
  const classSet = classSubjectSet(classId, term, year);
  const subjectCount = classSet.ids ? classSet.ids.length : subjects.length;
  const earlyYears = classSet.level === 'early-years';
  const key = gradeKey(classId, term, year);
  const classGrades = DB.get(KEYS.grades, {})[key] || {};
  const settings = DB.get(KEYS.settings, {});
  const simple = settings.reportLayout === 'simple';
  const weights = gradingWeights(settings, term, year);
  const gradingScheme = earlyYears ? 'early-years' : weights.class === 30 ? '30-70' : '50-50';

  const results = students.map(st => {
    const scores = classGrades[st.id] || {};
    const missingComponents = subjects.flatMap(subject => {
      const saved = scores[subject.id] || {};
      const missing = (simple ? [['Exam','e']] : [['Class/SBA','c'],['Exam','e']])
        .filter(([,key]) => !hasReportScore(saved[key], key === 'c' ? 60 : 100))
        .map(([label]) => label);
      return missing.length ? [`${subject.name}: ${missing.join(' and ')}`] : [];
    });
    // entries follow the subjects list order — required for "first 4" to be meaningful
    const entries = subjects
      .filter(sub => {
        const sc = scores[sub.id];
        if (!sc) return false;
        return simple ? hasReportScore(sc.e, 100) : (hasReportScore(sc.c, 60) && hasReportScore(sc.e, 100));
      })
      .map(sub => {
        const raw = scores[sub.id];
        if (simple) {
          // Simple layout: Class Score is never entered or used — Exam
          // Score alone (already out of 100) is the subject's Total.
          const total = Number(raw.e);
          return {
            subject: sub, rawExam: Number(raw.e), total,
            grade: getGradeFor(total, gradingScheme), remark: getRemarkFor(total, gradingScheme)
          };
        }
        const classScaled = scaleClass(Number(raw.c), weights.class);
        const examScaled = scaleExam(Number(raw.e), weights.exam);
        const total = classScaled + examScaled;
        return {
          subject: sub, rawClass: Number(raw.c), rawExam: Number(raw.e),
          classScaled, examScaled, total,
          grade: getGradeFor(total, gradingScheme), remark: getRemarkFor(total, gradingScheme)
        };
      });
    const totalSum = entries.reduce((a, b) => a + b.total, 0);
    const avg = entries.length ? totalSum / entries.length : 0;
    const aggregate = computeAggregate(entries, earlyYears, subjectCount);
    return {
      student: st, entries, totalSum, avg, aggregate, subjectCount, earlyYears, missingComponents,
      overallRemark: entries.length ? getRemarkFor(avg, gradingScheme) : null
    };
  });

  // Rank by aggregate ascending — lower aggregate is better, matching
  // how the aggregate is actually used to place students.
  const ranked = results.filter(r => r.aggregate !== null).slice().sort((a, b) => a.aggregate - b.aggregate);
  let rank = 0, lastAgg = null, seen = 0;
  ranked.forEach(r => {
    seen++;
    if (r.aggregate !== lastAgg) { rank = seen; lastAgg = r.aggregate; }
    r.position = rank;
    r.outOf = ranked.length;
  });
  results.forEach(r => {
    const match = ranked.find(x => x.student.id === r.student.id);
    r.position = match ? match.position : null;
    r.outOf = ranked.length;
  });
  return results;
}

// Per-subject class-wide position: e.g. "8th in Mathematics" for this class/term.
function computeSubjectPositions(classId, term, year) {
  const students = studentsForClassYear(classId, year);
  const subjects = reportSubjectsForClass(classId, term, year);
  const key = gradeKey(classId, term, year);
  const classGrades = DB.get(KEYS.grades, {})[key] || {};
  const settings = DB.get(KEYS.settings, {});
  const simple = settings.reportLayout === 'simple';
  const weights = gradingWeights(settings, term, year);
  const positions = {};

  subjects.forEach(sub => {
    const rows = [];
    students.forEach(st => {
      const sc = classGrades[st.id] && classGrades[st.id][sub.id];
      if (!sc) return;
      const has = simple ? sc.e !== undefined : (sc.c !== undefined && sc.e !== undefined);
      if (!has) return;
      const total = simple ? Number(sc.e) : (scaleClass(Number(sc.c), weights.class) + scaleExam(Number(sc.e), weights.exam));
      rows.push({ studentId: st.id, total });
    });
    rows.sort((a, b) => b.total - a.total);
    let rank = 0, last = null, seen = 0;
    const map = {};
    rows.forEach(r => {
      seen++;
      if (r.total !== last) { rank = seen; last = r.total; }
      map[r.studentId] = { position: rank, outOf: rows.length };
    });
    positions[sub.id] = map;
  });
  return positions;
}

/* ---------- Report Card Themes ---------- */
const REPORT_THEMES={
 bw:{id:'bw',name:'Theme 1',title:'Black & White',description:'A clean, printer-friendly monochrome report card with strong typography and minimal decoration.',primary:[20,20,20],dark:[10,10,10],accent:[20,20,20],paper:[255,255,255],light:[248,248,248],pale:[238,238,238],text:[20,20,20],muted:[82,82,82],rule:[190,190,190],white:[255,255,255],red:[120,30,30],headerH:39,headerRadius:0,tableRadius:0,cardRadius:0,footerH:7,footerAccent:1,headerTitleSize:15.5,bodyFont:'helvetica',cardTitle:7,panelTitle:7.5,tableFont:7.1,signatureH:20,legendH:17,infoH:35,cardH:30,borderless:false},
 schoolhub:{id:'schoolhub',name:'Theme 2',title:'SchoolHub Professional',description:'The current AlatiphA SchoolHub design with teal, green, gold and clean white cards.',primary:[24,112,99],dark:[22,80,69],accent:[201,162,39],paper:[241,239,230],light:[248,249,246],pale:[231,242,238],text:[22,36,28],muted:[92,111,99],rule:[205,220,214],white:[255,255,255],red:[156,58,40],headerH:39,headerRadius:4,tableRadius:2.5,cardRadius:2.5,footerH:9,footerAccent:1,headerTitleSize:15,bodyFont:'helvetica',cardTitle:7,panelTitle:7.5,tableFont:7.1,signatureH:21,legendH:18,infoH:36,cardH:31,borderless:false},
 modern:{id:'modern',name:'Theme 3',title:'Modern Academic',description:'A contemporary blue-green layout with crisp panels and a lighter visual hierarchy.',primary:[36,108,125],dark:[24,58,76],accent:[226,170,64],paper:[246,248,247],light:[238,244,246],pale:[229,241,243],text:[25,40,48],muted:[88,105,114],rule:[205,218,222],white:[255,255,255],red:[175,65,55],headerH:37,headerRadius:3,tableRadius:1.5,cardRadius:3,footerH:8,footerAccent:.8,headerTitleSize:15.5,bodyFont:'helvetica',cardTitle:7.2,panelTitle:7.4,tableFont:7,signatureH:20,legendH:17,infoH:35,cardH:30,borderless:false},
 classic:{id:'classic',name:'Theme 4',title:'Classic Academic',description:'A formal traditional report card with warm paper, structured borders and academic typography.',primary:[105,74,55],dark:[63,55,46],accent:[164,126,55],paper:[247,243,233],light:[251,249,244],pale:[240,233,218],text:[42,39,34],muted:[101,94,82],rule:[211,201,183],white:[255,255,255],red:[151,58,45],headerH:38,headerRadius:1.5,tableRadius:.8,cardRadius:1.5,footerH:8,footerAccent:.8,headerTitleSize:15,bodyFont:'times',cardTitle:7.1,panelTitle:7.2,tableFont:7,signatureH:20,legendH:17,infoH:35,cardH:30,borderless:false},
 executive:{id:'executive',name:'Theme 5',title:'Executive',description:'A premium compact presentation with deep navy, gold accents and high-contrast information panels.',primary:[31,65,92],dark:[20,37,55],accent:[198,156,48],paper:[242,244,244],light:[247,248,249],pale:[232,237,241],text:[25,34,43],muted:[90,101,111],rule:[204,212,218],white:[255,255,255],red:[166,58,52],headerH:39,headerRadius:4,tableRadius:2,cardRadius:2,footerH:8,footerAccent:.8,headerTitleSize:15.5,bodyFont:'helvetica',cardTitle:7.2,panelTitle:7.5,tableFont:7,signatureH:20,legendH:17,infoH:35,cardH:30,borderless:false},
 sage:{id:'sage',name:'Theme 6',title:'Sage Minimal',description:'A calm, borderless green layout using open space, soft panels and restrained accents.',primary:[52,102,84],dark:[31,67,55],accent:[183,145,62],paper:[248,247,240],light:[244,246,242],pale:[232,238,232],text:[32,47,40],muted:[91,105,96],rule:[214,221,214],white:[255,255,255],red:[150,62,48],headerH:38,headerRadius:5,tableRadius:0,cardRadius:4,footerH:7,footerAccent:.7,headerTitleSize:15.5,bodyFont:'helvetica',cardTitle:7.1,panelTitle:7.4,tableFont:7,signatureH:20,legendH:17,infoH:35,cardH:30,borderless:true},
 blueair:{id:'blueair',name:'Theme 7',title:'Blue Air',description:'An airy borderless blue design with soft fills, open sections and modern typography.',primary:[39,96,130],dark:[26,58,82],accent:[77,137,158],paper:[248,250,251],light:[243,247,249],pale:[231,240,245],text:[28,42,51],muted:[91,106,116],rule:[211,222,229],white:[255,255,255],red:[158,59,55],headerH:38,headerRadius:5,tableRadius:0,cardRadius:4,footerH:7,footerAccent:.7,headerTitleSize:15.5,bodyFont:'helvetica',cardTitle:7.1,panelTitle:7.4,tableFont:7,signatureH:20,legendH:17,infoH:35,cardH:30,borderless:true},
 rose:{id:'rose',name:'Theme 8',title:'Rose Editorial',description:'A refined burgundy and blush editorial style with selective borders and elegant typography.',primary:[126,57,72],dark:[76,34,45],accent:[190,132,115],paper:[249,244,242],light:[252,249,248],pale:[242,229,229],text:[47,35,38],muted:[111,88,93],rule:[222,204,207],white:[255,255,255],red:[145,49,55],headerH:38,headerRadius:2,tableRadius:1,cardRadius:2,footerH:8,footerAccent:.8,headerTitleSize:15.5,bodyFont:'times',cardTitle:7.1,panelTitle:7.4,tableFont:7,signatureH:20,legendH:17,infoH:35,cardH:30,borderless:false}
};
function getReportTheme(settings){return REPORT_THEMES[(settings&&settings.reportTheme)||'bw']||REPORT_THEMES.bw;}
function renderReportThemePicker(){const host=document.getElementById('reportThemePicker');if(!host)return;const activeId=DB.get(KEYS.settings,{}).reportTheme||'bw';host.innerHTML=`<div class="report-theme-active"><div class="report-theme-active-icon">✦</div><div><span class="report-theme-kicker">ACTIVE THEME</span><h3>${escapeHtml(REPORT_THEMES[activeId].title)}</h3><p>${escapeHtml(REPORT_THEMES[activeId].description)}</p></div></div><div class="report-theme-grid">${Object.values(REPORT_THEMES).map(t=>`<article class="report-theme-card ${t.id===activeId?'active':''}"><div class="report-theme-preview" data-theme="${t.id}"><div class="rtp-head"><span></span><b>${escapeHtml(t.title)}</b><i></i></div><div class="rtp-meta"><span></span><span></span></div><div class="rtp-table"><b></b><b></b><b></b><b></b><b></b></div><div class="rtp-bottom"><span></span><span></span></div><div class="rtp-footer"></div></div><div class="report-theme-card-body"><h3>${escapeHtml(t.name)} <small>${escapeHtml(t.title)}</small></h3><p>${escapeHtml(t.description)}</p><div class="report-theme-actions"><button type="button" class="report-theme-preview-btn" data-theme-preview="${t.id}">⌕ Preview</button><button type="button" class="btn-primary report-theme-apply" data-theme-apply="${t.id}">${t.id===activeId?'✓ Active':'Apply'}</button></div></div></article>`).join('')}</div>`;host.querySelectorAll('[data-theme-apply]').forEach(b=>b.addEventListener('click',()=>applyReportTheme(b.dataset.themeApply)));host.querySelectorAll('[data-theme-preview]').forEach(b=>b.addEventListener('click',()=>previewReportTheme(b.dataset.themePreview)));}
async function applyReportTheme(themeId){if(!enforceGuestTrial())return;if(!REPORT_THEMES[themeId])return;if(isActiveGuest() && themeId!=='bw'){requireSchoolAccountForPaidFeature('using a premium report theme');return;}if(!requireHeadTeacher('change the report card theme'))return;if(themeId!=='bw' && !(await ensureCreditsAvailable(1,'using a premium report theme')))return;const s=DB.get(KEYS.settings,{});s.reportTheme=themeId;DB.set(KEYS.settings,s);const sel=document.getElementById('reportThemeSelect');if(sel)sel.value=themeId;auditAction('update','report-theme',themeId,`Applied report card theme: ${REPORT_THEMES[themeId].title}`);renderReportThemePicker();}
async function previewReportTheme(themeId) { return window.SchoolHubThemePreview.open(themeId); }

function drawReportPreviewWatermark(doc) {
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(24);
  doc.setTextColor(180, 50, 50);
  for (let y = 70; y < 290; y += 55) doc.text('SAMPLE - NOT FOR OFFICIAL USE', 105, y, { align: 'center', angle: 25 });
}

/* ---------- Reports ---------- */
document.getElementById('reportThemesBtn')?.addEventListener('click', () => {
  const picker = document.getElementById('reportThemePicker');
  if (!picker) return;
  picker.classList.toggle('hidden');
  const expanded = !picker.classList.contains('hidden');
  const button = document.getElementById('reportThemesBtn');
  button.textContent = expanded ? 'Hide Themes' : 'Show Themes';
  button.setAttribute('aria-expanded', String(expanded));
  if (expanded) renderReportThemePicker();
});

function renderReportsClassSelect() {
  const sel = document.getElementById('reportsClassSelect');
  fillClassSelect(sel);
  [...sel.options].forEach(option=>{if(option.value&&!canPrintClassReports(option.value))option.remove();});
  renderReportsStudentList();
  renderClassStatistics();
}

function renderReportCreditStatus() {
  const host = document.getElementById('reportCreditStatus');
  if (!host) return;
  const batchButton = document.getElementById('generateAllBtn');
  if (batchButton) batchButton.textContent = hasSchoolLifetimeLicence() || reportBillingIsFree()
    ? 'Generate Class Batch PDF' : 'Generate Class Batch PDF (Credits Required)';
  const canManageBilling = isHeadTeacher();
  if (!FIREBASE_ENABLED || !currentSchoolId) {
    host.innerHTML = `<span><strong>${bwFreeRemaining()} of 10 free guest Black &amp; White reports remaining.</strong> Register your school for its term allowance and credits.</span>` +
      (canManageBilling ? `<div class="credit-actions"><button type="button" class="btn-secondary" id="reportBillingLink">Billing &amp; Credits</button></div>` : '');
  } else if (hasSchoolLifetimeLicence()) {
    host.innerHTML = `<span><strong>${isBillingTestMode() ? 'Test ' : ''}${escapeHtml(schoolLicenceLabel())} active.</strong> Unlimited reports for all authorized school staff. No credits required.</span>`;
  } else if (!canManageBilling) {
    host.innerHTML = `<span><strong>${bwFreeRemaining()} of 10 free Black &amp; White reports left this term.</strong> ${reportBillingMessage()}</span>`;
  } else {
    const balance = displayedBillingBalance();
    const status = BILLING_SUSPENDED ? reportBillingMessage() : '10 free single Black & White reports per school per term, then 1 credit each; batches require credits.';
    host.innerHTML = `<span><strong>${balance} ${isBillingTestMode() ? 'test' : 'report'} credit${balance === 1 ? '' : 's'}</strong> available for this school · GH₵${(balance * REPORT_CREDIT_PRICE_GHS).toFixed(2)} ${isBillingTestMode() ? 'test value (no real money)' : 'value'} · <strong>${bwFreeRemaining()} of 10 free Black &amp; White reports left this term</strong> · <em>${status}</em></span><div class="credit-actions"><button type="button" class="btn-secondary" id="reportBillingLink">Billing &amp; Credits</button></div>`;
  }
  document.getElementById('reportBillingLink')?.addEventListener('click', () => { if (isHeadTeacher()) showView('billing'); });
}

let reportShareScope = '';
const reportShareSelection = new Set();
const reportShareStatus = new Map();
const reportDeliveryStatus = new Map();
let reportDeliveryBusy = false;
let reportSendBusy = false;
let reportShareProgress = '';

async function refreshReportDeliveryStatuses(results, settings) {
  if (reportDeliveryBusy || !currentSchoolId || typeof firebase === 'undefined' || !firebase.functions) return;
  const selected = results.filter(result => reportShareSelection.has(String(result.student.id)));
  if (!selected.length) return;
  const scope = reportShareScope;
  reportDeliveryBusy = true;
  let checked = false;
  reportShareProgress = `Checking delivery for ${selected.length} learner${selected.length === 1 ? '' : 's'}…`;
  renderReportShareQueue(results, settings);
  try {
    for (let i = 0; i < selected.length; i += 25) {
      const batch = selected.slice(i, i + 25);
      const response = await firebase.functions().httpsCallable('getReportDeliveryOverview')({
        expectedSchoolId: currentSchoolId, classId: batch[0].student.classId,
        studentIds: batch.map(result => String(result.student.id))
      });
      if (scope !== reportShareScope) return;
      (response.data?.rows || []).forEach(row => reportDeliveryStatus.set(String(row.studentId), row));
      checked = true;
      reportShareProgress = `Checked ${Math.min(i + 25, selected.length)} of ${selected.length} learners.`;
      renderReportShareQueue(results, settings);
    }
  } catch (error) {
    reportShareProgress = `Could not check delivery: ${error.message || error}. Try Refresh status.`;
  } finally {
    reportDeliveryBusy = false;
    if (scope === reportShareScope) {
      renderReportShareQueue(results, settings);
      if (checked && results.some(result => reportShareSelection.has(String(result.student.id)) && !reportDeliveryStatus.has(String(result.student.id)))) {
        refreshReportDeliveryStatuses(results, settings);
      }
    }
  }
}

function reportShareStudent(result) {
  const records = DB.get(KEYS.students, []);
  return (Array.isArray(records) ? records : []).find(item => String(item.id) === String(result.student.id)) || result.student;
}

function reportShareContact(student) {
  const email = String(student.parentEmail || '').trim();
  const phone = guardianWhatsAppDigits(student.parentPhone);
  return { email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '', phone };
}

function reportShareStatusText(state) {
  return ({ ready: 'PDF ready. Use Share PDF in the open window.', handoff: 'Handed to your device. Confirm it was sent before marking sent.', fallback: 'Tap Save PDF, open the parent draft, attach the file, then mark sent.', cancelled: 'Sharing closed. Nothing is marked sent.', unmarked: 'Not marked sent. Prepare the PDF again if needed.', sent: 'Marked sent by you.' })[state] || 'Not prepared';
}

function reportDeliveryLabels(result) {
  const row = reportDeliveryStatus.get(String(result.student.id));
  if (!row) return ['PDF: status not checked', 'Email: status not checked', 'Parent Portal: status not checked'];
  const pdf = row.published ? 'PDF: published and ready' : 'PDF: not published';
  const email = row.emailState === 'accepted' ? 'Email: accepted by mail server'
    : row.emailState === 'outdated' ? 'Email: earlier PDF sent; updated PDF not sent'
    : row.emailState === 'needs-review' ? 'Email: failed or unconfirmed; check Sent before retrying'
    : row.emailState === 'sending' ? 'Email: sending or unconfirmed; refresh status'
    : 'Email: not sent directly';
  const portal = row.published && row.parentLinked ? 'Parent Portal: published report available'
    : row.published ? 'Parent Portal: PDF published, no linked parent' : 'Parent Portal: report unavailable';
  return [pdf, email, portal];
}

async function sendReportEmailFromQueue(result, settings, scope, retry = false, senderStatus = null) {
  const student = reportShareStudent(result);
  const id = String(student.id);
  const row = reportDeliveryStatus.get(id);
  if (!row?.published || !row.reportId || !row.recipient) throw Error('Publish the PDF and save a parent email before sending.');
  if (row.emailState === 'accepted') return 'already accepted';
  if (row.emailState === 'sending') throw Error('An earlier send may still be in progress. Refresh status before retrying.');
  if (row.emailState === 'needs-review' && !retry) throw Error('Check the school mailbox Sent folder before retrying this unconfirmed email.');
  const status = senderStatus || await firebase.functions().httpsCallable('getSchoolMailStatus')({ expectedSchoolId: currentSchoolId });
  if (!status.data?.configured) throw Error('Connect the school outgoing email in Settings first.');
  if (scope !== reportShareScope) throw Error('The selected class changed.');
  const subject = `${student.name}'s ${settings.currentTerm || ''} ${settings.currentYear || ''} report card`;
  const message = `Dear ${student.guardianName || 'Parent/Guardian'},\n\nPlease find ${student.name}'s report card attached.\n\n${settings.schoolName || 'School'}`;
  reportDeliveryStatus.set(id, { ...row, emailState: 'sending' });
  try {
    const response = await firebase.functions().httpsCallable('sendParentReportEmail')({
      expectedSchoolId: currentSchoolId, reportId: row.reportId, requestId: crypto.randomUUID(),
      recipient: row.recipient, subject, text: message
    });
    if (!response.data?.accepted) throw Error('The mail server did not confirm acceptance. Check Sent before retrying.');
    reportDeliveryStatus.set(id, { ...row, emailState: 'accepted', emailAt: Date.now() });
    return 'accepted';
  } catch (error) {
    reportDeliveryStatus.set(id, { ...row, emailState: 'needs-review' });
    throw error;
  }
}

async function reviewPublishedReportBeforeEmail(result, settings, row) {
  const response = await firebase.functions().httpsCallable('getSchoolReportPreview')({ expectedSchoolId: currentSchoolId, reportId: row.reportId });
  const data = response.data || {};
  if (String(data.studentId) !== String(result.student.id)) throw Error('The published PDF belongs to another learner. Refresh report status.');
  const bytes = Uint8Array.from(atob(data.pdfBase64 || ''), character => character.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const scale = reportPreviewScale({ earlyYears: !!result.earlyYears, classWeight: gradingWeights(settings, data.term, data.year).class });
  const recipient = String(row.recipient || '').trim().toLowerCase();
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'about-overlay';
    overlay.id = 'publishedReportReviewDialog';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'publishedReportReviewTitle');
    overlay.innerHTML = `<div class="about-box"><h2 id="publishedReportReviewTitle">Review published report</h2><p><strong>${escapeHtml(result.student.name)}</strong> · ${escapeHtml(data.term || '')} ${escapeHtml(data.year || '')}</p><p><strong>Grade scale in current setup:</strong> ${escapeHtml(scale.title)}</p><p class="hint">Check the grade legend inside the published PDF. It may reflect an earlier setup.</p><p><strong>Parent email recipient:</strong> ${escapeHtml(recipient)}</p><iframe title="Published report PDF preview" src="${url}#toolbar=0&amp;navpanes=0"></iframe><p class="hint">If the PDF is blank here, open it in a new tab before sending.</p><a href="${url}" target="_blank" rel="noopener" class="btn-secondary">Open PDF</a><label class="report-review-check"><input type="checkbox" data-published-reviewed> I checked this PDF, scale and recipient.</label><div class="prepared-report-actions"><button type="button" class="btn-primary" data-published-send disabled>Send this PDF by email</button><button type="button" class="btn-text" data-published-cancel>Cancel</button></div></div>`;
    const finish = approved => { overlay.remove(); setTimeout(() => URL.revokeObjectURL(url), 60000); resolve(approved); };
    const reviewed = overlay.querySelector('[data-published-reviewed]');
    const send = overlay.querySelector('[data-published-send]');
    reviewed.addEventListener('change', () => { send.disabled = !reviewed.checked; });
    send.addEventListener('click', () => { if (reviewed.checked) finish(true); });
    overlay.querySelector('[data-published-cancel]').addEventListener('click', () => finish(false));
    overlay.addEventListener('keydown', event => { if (event.key === 'Escape') finish(false); });
    document.body.appendChild(overlay);
    reviewed.focus();
  });
}

function renderReportShareQueue(results, settings) {
  const panel = document.getElementById('reportShareQueue');
  const entries = document.getElementById('reportShareQueueEntries');
  const count = document.getElementById('reportShareCount');
  if (!panel || !entries || !count) return;
  const selected = results.filter(result => reportShareSelection.has(String(result.student.id)));
  const sent = selected.filter(result => reportShareStatus.get(String(result.student.id)) === 'sent').length;
  const accepted = selected.filter(result => reportDeliveryStatus.get(String(result.student.id))?.emailState === 'accepted').length;
  const retryCount = selected.filter(result => reportDeliveryStatus.get(String(result.student.id))?.emailState === 'needs-review').length;
  count.textContent = `${selected.length} selected · ${accepted} email accepted · ${retryCount} need review · ${sent} manually marked sent`;
  const progress = document.getElementById('reportShareProgress');
  if (progress) progress.textContent = reportShareProgress;
  const retryList = document.getElementById('reportShareRetryList');
  if (retryList) {
    const failures = selected.filter(result => reportDeliveryStatus.get(String(result.student.id))?.emailState === 'needs-review');
    retryList.innerHTML = failures.length ? `<strong>Retry after checking Sent (${failures.length})</strong><ul>${failures.map(result => `<li>${escapeHtml(reportShareStudent(result).name || 'Learner')} · ${escapeHtml(reportDeliveryStatus.get(String(result.student.id)).recipient || 'No parent email')}</li>`).join('')}</ul>` : '';
  }
  entries.innerHTML = selected.length ? `<ul class="report-share-queue-list">${selected.slice(0, reportQueueVisibleCount).map(result => {
    const student = reportShareStudent(result);
    const contact = reportShareContact(student);
    const id = escapeHtml(String(result.student.id));
    const state = reportShareStatus.get(String(result.student.id)) || '';
    const delivery = reportDeliveryStatus.get(String(result.student.id));
    const labels = reportDeliveryLabels(result);
    const noResults = !result.entries.length;
    const scoresIncomplete = Number(result.subjectCount || 0) > result.entries.length;
    return `<li class="report-share-queue-row">
      <div class="report-share-queue-person"><strong>${escapeHtml(student.name || 'Learner')}</strong><span>Email: ${contact.email ? escapeHtml(contact.email) : 'Not saved'} · WhatsApp: ${contact.phone ? escapeHtml(String(student.parentPhone)) : 'Not saved'}</span><small>${escapeHtml(noResults ? 'No grades entered for this learner yet.' : scoresIncomplete ? 'Some scores are missing. Review Report readiness before sending.' : reportShareStatusText(state))}</small><div class="report-delivery-labels">${labels.map(label => `<span>${escapeHtml(label)}</span>`).join('')}</div></div>
      <div class="report-share-queue-actions"><button type="button" class="report-share-prepare" data-id="${id}" data-channel="email" ${contact.email && !noResults ? '' : 'disabled'}>Email PDF</button><button type="button" class="report-share-prepare" data-id="${id}" data-channel="whatsapp" ${contact.phone && !noResults ? '' : 'disabled'}>WhatsApp PDF</button><button type="button" class="report-share-send" data-id="${id}" ${delivery?.published && delivery?.recipient && !['accepted', 'sending'].includes(delivery?.emailState) ? '' : 'disabled'}>${delivery?.emailState === 'needs-review' ? 'Retry direct email' : 'Send direct email'}</button><button type="button" class="report-share-mark" data-id="${id}" ${['handoff', 'fallback', 'sent'].includes(state) ? '' : 'disabled'}>${state === 'sent' ? 'Undo sent' : 'Mark sent'}</button></div>
    </li>`;
  }).join('')}</ul>${selected.length > reportQueueVisibleCount ? `<button type="button" class="btn-secondary report-share-more">Show ${Math.min(30, selected.length - reportQueueVisibleCount)} more selected learners</button>` : ''}` : '<p class="hint">Choose learners from the report list below.</p>';
  const scope = reportShareScope;
  entries.querySelector('.report-share-more')?.addEventListener('click', () => { reportQueueVisibleCount += 30; renderReportShareQueue(results, settings); });
  entries.querySelectorAll('.report-share-send').forEach(button => button.addEventListener('click', async () => {
    const result = results.find(item => String(item.student.id) === button.dataset.id);
    if (!result || scope !== reportShareScope) return;
    const row = reportDeliveryStatus.get(button.dataset.id);
    const retry = row?.emailState === 'needs-review';
    if (retry && !confirm('Check the school mailbox Sent folder first. Retry only if this report was not sent.')) return;
    button.disabled = true;
    reportShareProgress = `Loading ${result.student.name}'s published PDF for review…`;
    renderReportShareQueue(results, settings);
    try {
      const approved = await reviewPublishedReportBeforeEmail(result, settings, row);
      if (!approved || scope !== reportShareScope) { reportShareProgress = 'Email review cancelled. Nothing was sent.'; }
      else { await sendReportEmailFromQueue(result, settings, scope, retry); reportShareProgress = `Email accepted for ${result.student.name}.`; }
    }
    catch (error) { reportShareProgress = `${result.student.name}: ${error.message || error}`; }
    if (scope === reportShareScope) renderReportShareQueue(results, settings);
  }));
  entries.querySelectorAll('.report-share-prepare').forEach(button => button.addEventListener('click', () => runReportAction(button, async () => {
    const result = results.find(item => String(item.student.id) === button.dataset.id);
    if (!result || scope !== reportShareScope) return;
    const student = reportShareStudent(result);
    const contact = reportShareContact(student);
    const channel = button.dataset.channel;
    const recipient = channel === 'email' ? contact.email : contact.phone;
    if (!recipient) { alert('Add the parent contact in Students → Edit, then try again.'); return; }
    const subject = `${student.name}'s ${settings.currentTerm || ''} ${settings.currentYear || ''} report card`;
    const message = `Dear ${student.guardianName || 'Parent/Guardian'},\n\nPlease find ${student.name}'s report card attached.\n\n${settings.schoolName || 'School'}`;
    const updateStatus = state => { if (scope === reportShareScope) { reportShareStatus.set(String(student.id), state); renderReportShareQueue(results, settings); } };
    const outcome = await generateCommunicationReport(student.id, {
      channel, recipient, subject, text: message,
      onResult: resultState => {
        if (resultState === 'shared') updateStatus('handoff');
        else if (resultState === 'fallback') updateStatus('fallback');
        else if (resultState === 'cancelled') updateStatus('cancelled');
      }
    });
    if (outcome === 'ready') updateStatus('ready');
    else if (outcome === 'fallback') updateStatus('fallback');
  })));
  entries.querySelectorAll('.report-share-mark').forEach(button => button.addEventListener('click', () => {
    const id = button.dataset.id;
    if (scope !== reportShareScope) return;
    const state = reportShareStatus.get(id);
    if (!['handoff', 'fallback', 'sent'].includes(state)) return;
    reportShareStatus.set(id, state === 'sent' ? 'unmarked' : 'sent');
    renderReportShareQueue(results, settings);
  }));
}

function renderReportReadiness(results, subjects, classGrades = {}, simple = false) {
  const panel = document.getElementById('reportReadinessPanel');
  if (!panel) return;
  panel.hidden = !results.length;
  if (!results.length) return;
  const rows = results.map(result => ({ result, readiness: reportReadinessFor(result, subjects, classGrades?.[result.student.id], simple) }));
  const ready = rows.filter(row => row.readiness.status === 'ready').length;
  const incomplete = rows.filter(row => row.readiness.status === 'incomplete').length;
  const noScores = rows.length - ready - incomplete;
  document.getElementById('reportReadinessSummary').textContent = `${ready} ready · ${incomplete} need review · ${noScores} blocked (no scores). A PDF shows only completed subjects. Review missing scores before generating or sending.`;
  const reviewRows = rows.filter(row => row.readiness.status === 'incomplete');
  const blockedRows = rows.filter(row => row.readiness.status === 'no-scores');
  const details = (items, title, blocked) => items.length
    ? `<details><summary>${title} (${items.length})</summary><ul>${items.slice(0, 30).map(({result, readiness}) => `<li><strong>${escapeHtml(result.student.name)}</strong>: ${blocked ? 'No valid Class/SBA or Exam scores. Enter scores before generating.' : `${escapeHtml(readiness.missing.join(', ') || 'Some components are missing')}. Included in PDF: ${escapeHtml(readiness.included.join(', ') || 'none')}.`}</li>`).join('')}</ul>${items.length > 30 ? `<p>Showing 30 of ${items.length}. Open each learner below for their details.</p>` : ''}</details>` : '';
  document.getElementById('reportReadinessIssues').innerHTML = reviewRows.length || blockedRows.length
    ? details(reviewRows, 'Review partial results before generating', false) + details(blockedRows, 'Blocked: no scores entered', true)
    : '<p>Every selected subject has a complete score for each learner.</p>';
}

function renderReportsStudentList() {
  const renderStarted = typeof performance !== 'undefined' ? performance.now() : 0;
  const readinessPanel = document.getElementById('reportReadinessPanel');
  if (readinessPanel) readinessPanel.hidden = true;
  const reportPager = document.getElementById('reportsListPagination');
  if (reportPager) reportPager.hidden = true;
  renderReportCreditStatus();
  if (hasSchoolBillingAccount()) refreshBillingAccount(true).then(() => renderReportCreditStatus());
  const classId = document.getElementById('reportsClassSelect').value;
  const queuePanel = document.getElementById('reportShareQueue');
  if (queuePanel) queuePanel.hidden = !classId || !canPrintClassReports(classId);
  if (classId && !canAccessClass(classId)) { document.getElementById('reportsStudentList').innerHTML = '<li class="empty">You do not have access to this class.</li>'; return; }
  const list = document.getElementById('reportsStudentList');
  list.innerHTML = '';
  const allowed=!!classId&&canPrintClassReports(classId);
  document.getElementById('generateAllBtn').hidden=!allowed;
  document.getElementById('generateAllBtn').classList.toggle('hidden',!allowed);
  if(!allowed){list.innerHTML='<li class="empty">Complete parent reports are available to the Head Teacher and assigned class/form teachers. Subject teachers can export their results from Grades.</li>';return;}
  if (!classId) { list.innerHTML = '<li class="empty">Add a class first.</li>'; return; }
  const settings = DB.get(KEYS.settings, {});
  const scope = [typeof currentSchoolId === 'undefined' ? 'guest' : (currentSchoolId || 'guest'), typeof currentUid === 'undefined' ? 'guest' : (currentUid || 'guest'), classId, settings.currentTerm, settings.currentYear].join('|');
  if (scope !== reportShareScope) { reportShareScope = scope; reportShareSelection.clear(); reportShareStatus.clear(); reportDeliveryStatus.clear(); reportShareProgress = ''; reportListVisibleCount = REPORT_RESULTS_PAGE_SIZE; reportQueueVisibleCount = 30; }
  const results = computeClassResults(classId, settings.currentTerm, settings.currentYear);
  if (!results.length) { list.innerHTML = '<li class="empty">No students in this class.</li>'; return; }
  const reportSubjects = reportSubjectsForClass(classId, settings.currentTerm, settings.currentYear);
  const classGrades = DB.get(KEYS.grades, {})[gradeKey(classId, settings.currentTerm, settings.currentYear)] || {};
  renderReportReadiness(results, reportSubjects, classGrades, settings.reportLayout === 'simple');
  if (reportListFocusId) {
    const focusIndex = results.findIndex(result => String(result.student.id) === reportListFocusId);
    if (focusIndex >= 0) reportListVisibleCount = Math.max(reportListVisibleCount, focusIndex + 1);
    reportListFocusId = '';
  }
  const shownResults = results.slice(0, reportListVisibleCount);
  const pagination = document.getElementById('reportsListPagination');
  if (pagination) pagination.hidden = shownResults.length >= results.length;
  const paginationStatus = document.getElementById('reportsListPaginationStatus');
  if (paginationStatus) paginationStatus.textContent = `Showing ${shownResults.length} of ${results.length} learners.`;
  const moreReports = document.getElementById('reportsListMoreBtn');
  if (moreReports) {
    moreReports.textContent = `Show ${Math.min(REPORT_RESULTS_PAGE_SIZE, results.length - shownResults.length)} more learners`;
    moreReports.onclick = () => { reportListVisibleCount += REPORT_RESULTS_PAGE_SIZE; renderReportsStudentList(); };
  }
  shownResults.forEach(r => {
    const li = document.createElement('li');
    li.className = 'report-student-row';
    const readiness = reportReadinessFor(r, reportSubjects, classGrades[r.student.id], settings.reportLayout === 'simple');
    const student = reportShareStudent(r);
    const parentEmail = String(student.parentEmail || '').trim();
    const parentPhone = String(student.parentPhone || '').trim();
    const parentContact = reportShareContact(student);
    const readinessLabel = readiness.status === 'ready' ? 'Ready' : readiness.status === 'no-scores' ? 'Blocked: no scores' : 'Review missing scores';
    li.innerHTML = `<div class="report-student-info"><strong>${escapeHtml(r.student.name)}</strong>
        <label class="report-share-select"><input type="checkbox" class="report-share-check" data-id="${escapeHtml(String(r.student.id))}" ${reportShareSelection.has(String(r.student.id)) ? 'checked' : ''}> Add to sharing list</label>
        <div class="meta">${r.entries.length} of ${r.subjectCount||r.entries.length} subject(s) · Avg ${r.entries.length ? r.avg.toFixed(1) : '—'}${r.entries.length ? (r.entries.length < r.subjectCount ? ' · Incomplete results' : '') : ' · No complete results yet'}</div>
        <details class="report-readiness-detail"><summary>${readinessLabel} · Review report contents</summary><p>Included in PDF: ${escapeHtml(readiness.included.join(', ') || 'none')}</p><p>Missing scores: ${escapeHtml(readiness.missing.join(', ') || 'none')}</p><p>Parent email: ${parentContact.email ? escapeHtml(parentContact.email) : parentEmail ? 'invalid — correct in Students' : 'not saved'} · WhatsApp phone: ${parentContact.phone ? escapeHtml(parentPhone) : parentPhone ? 'invalid — correct in Students' : 'not saved'}</p></details></div>
      <div class="actions report-student-actions">
        <button class="gen" data-id="${r.student.id}" ${readiness.status === 'no-scores' ? 'disabled title="Enter at least one Class/SBA or Exam score first"' : ''}>Generate PDF</button>
        <button class="share" data-id="${r.student.id}">Share summary</button>
        ${isHeadTeacher() ? `<button class="message-parent" data-id="${escapeHtml(String(r.student.id))}">Message parent</button>` : ''}
      </div>`;
    list.appendChild(li);
  });
  list.querySelectorAll('.gen').forEach(btn => {
    btn.addEventListener('click', () => runReportAction(btn, async () => {
      const studentId = btn.dataset.id;
      const result = results.find(r => r.student.id === studentId);
      const positions = computeSubjectPositions(classId, settings.currentTerm, settings.currentYear);
      const numOnRoll = studentsForClassYear(classId, settings.currentYear).length;
      const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);
      const remarksAll = DB.get(KEYS.remarks, {})[gradeKey(classId, settings.currentTerm, settings.currentYear)] || {};
      await generateSinglePDF(result, positions, numOnRoll, classInfo, remarksAll[studentId] || {});
    }));
  });
  list.querySelectorAll('.share').forEach(btn => {
    btn.addEventListener('click', () => {
      const studentId = btn.dataset.id;
      const result = results.find(r => r.student.id === studentId);
      const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);
      shareResultViaWhatsApp(result, classInfo, settings);
    });
  });
  list.querySelectorAll('.message-parent').forEach(btn => btn.addEventListener('click', () => {
    openLearnerCommunication(btn.dataset.id, 'report-card');
  }));
  list.querySelectorAll('.report-share-check').forEach(input => input.addEventListener('change', () => {
    if (input.checked) reportShareSelection.add(input.dataset.id);
    else reportShareSelection.delete(input.dataset.id);
    renderReportShareQueue(results, settings);
    refreshReportDeliveryStatuses(results, settings);
  }));
  const selectReady = document.getElementById('reportShareSelectReady');
  const clear = document.getElementById('reportShareClear');
  if (selectReady) selectReady.onclick = () => {
    results.forEach(result => { const contact = reportShareContact(reportShareStudent(result)); if (result.entries.length && (contact.email || contact.phone)) reportShareSelection.add(String(result.student.id)); });
    list.querySelectorAll('.report-share-check').forEach(input => { input.checked = reportShareSelection.has(input.dataset.id); });
    renderReportShareQueue(results, settings);
    refreshReportDeliveryStatuses(results, settings);
  };
  const refresh = document.getElementById('reportShareRefresh');
  if (refresh) refresh.onclick = () => refreshReportDeliveryStatuses(results, settings);
  const sendReady = document.getElementById('reportShareSendReady');
  if (sendReady) sendReady.onclick = async () => {
    if (reportSendBusy || reportDeliveryBusy) return;
    const ready = results.filter(result => {
      const row = reportDeliveryStatus.get(String(result.student.id));
      return reportShareSelection.has(String(result.student.id)) && row?.published && row?.recipient && (!row.emailState || row.emailState === 'outdated');
    });
    if (!ready.length) { reportShareProgress = 'No unsent, published reports with saved parent email are ready. Refresh status or review the list.'; renderReportShareQueue(results, settings); return; }
    if (!confirm(`Review ${ready.length} published report PDF${ready.length === 1 ? '' : 's'} one by one before sending? Each email needs its own approval.`)) return;
    reportSendBusy = true;
    const activeScope = reportShareScope;
    let accepted = 0, failed = 0, stopped = false;
    try {
      const senderStatus = await firebase.functions().httpsCallable('getSchoolMailStatus')({ expectedSchoolId: currentSchoolId });
      if (!senderStatus.data?.configured) throw Error('Connect the school outgoing email in Settings first.');
      for (let i = 0; i < ready.length; i++) {
        if (activeScope !== reportShareScope) break;
        reportShareProgress = `Reviewing ${i + 1} of ${ready.length}: ${ready[i].student.name} · ${accepted} accepted · ${failed} need review`;
        renderReportShareQueue(results, settings);
        try {
          const row = reportDeliveryStatus.get(String(ready[i].student.id));
          const approved = await reviewPublishedReportBeforeEmail(ready[i], settings, row);
          if (!approved || activeScope !== reportShareScope) { stopped = true; break; }
          await sendReportEmailFromQueue(ready[i], settings, activeScope, false, senderStatus); accepted++;
        }
        catch { failed++; }
      }
      reportShareProgress = `${stopped ? 'Batch stopped' : 'Batch finished'}: ${accepted} email${accepted === 1 ? '' : 's'} accepted; ${failed} need review.${stopped ? ' Nothing was sent for the remaining learners.' : ' Check Sent before retrying an unconfirmed email.'}`;
    } catch (error) { reportShareProgress = error.message || 'Batch sending could not start. Check outgoing mail settings.'; }
    finally { reportSendBusy = false; if (activeScope === reportShareScope) renderReportShareQueue(results, settings); }
  };
  if (clear) clear.onclick = () => {
    reportShareSelection.clear();
    list.querySelectorAll('.report-share-check').forEach(input => { input.checked = false; });
    renderReportShareQueue(results, settings);
  };
  renderReportShareQueue(results, settings);
  recordScreenRender('Reports', renderStarted, shownResults.length);
}

// Opens a WhatsApp chat with the student's saved parent phone number,
// pre-filled with a short summary of their result. No server involved —
// this is just the public wa.me deep link, so it works whether or not
// WhatsApp is installed (falls back to WhatsApp Web).
function shareResultViaWhatsApp(result, classInfo, settings) {
  const student = studentsForClassYear(classInfo?.id, settings.currentYear).find(item => item.id === result.student.id);
  if (!student) {
    alert('Reopen Reports and select the learner again.');
    return;
  }
  const digits = guardianWhatsAppDigits(student.parentPhone);
  if (!digits) {
    alert(guardianPhoneHelp(student));
    return;
  }
  const lines = [
    `${settings.schoolName || 'School'} — Report Card`,
    `Name: ${result.student.name}`,
    `Class: ${classInfo ? classInfo.name : ''}  Term: ${settings.currentTerm || ''}  Year: ${settings.currentYear || ''}`,
    `Class Position: ${result.position ? ordinal(result.position) : '-'}`,
    `Total Score: ${result.totalSum}`,
    `Aggregate: ${result.aggregate !== null ? result.aggregate : '-'}`
  ];
  const message = lines.join('\n');
  const url = `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
  window.open(url, '_blank');
}

// Pass/fail uses the total score so numeric grades and Nursery/KG letters
// are counted consistently (50+ is a pass).
function computeClassStatistics(classId, term, year) {
  const results = computeClassResults(classId, term, year);
  const subjects = reportSubjectsForClass(classId, term, year);

  const subjectStats = subjects.map(sub => {
    const scores = [];
    results.forEach(r => {
      const en = r.entries.find(e => e.subject.id === sub.id);
      if (en) scores.push({ value: en.total, grade: en.grade, studentName: r.student.name });
    });
    if (!scores.length) return { subject: sub, count: 0 };
    const sum = scores.reduce((a, b) => a + b.value, 0);
    const average = sum / scores.length;
    const highest = scores.reduce((a, b) => (b.value > a.value ? b : a));
    const lowest = scores.reduce((a, b) => (b.value < a.value ? b : a));
    const passCount = scores.filter(s => s.value >= 50).length;
    const passRate = (passCount / scores.length) * 100;
    return { subject: sub, count: scores.length, average, highest, lowest, passRate };
  });

  const withAgg = results.filter(r => r.aggregate !== null);
  const allEntries = results.flatMap(r => r.entries);
  const classAverage = allEntries.length ? allEntries.reduce((a, b) => a + b.total, 0) / allEntries.length : 0;
  const overallPassCount = allEntries.filter(e => e.total >= 50).length;
  const overallPassRate = allEntries.length ? (overallPassCount / allEntries.length) * 100 : 0;
  const topStudent = withAgg.length ? withAgg.slice().sort((a, b) => a.aggregate - b.aggregate)[0] : null;

  return {
    subjectStats, studentsWithResults: withAgg.length, totalStudents: results.length,
    classAverage, overallPassRate, topStudent
  };
}

let statsExpanded = false; // secondary info — collapsed by default

function renderClassStatistics() {
  const classId = document.getElementById('reportsClassSelect').value;
  const wrap = document.getElementById('classStatsWrap');
  if (!classId) { wrap.innerHTML = ''; return; }
  const settings = DB.get(KEYS.settings, {});
  const stats = computeClassStatistics(classId, settings.currentTerm, settings.currentYear);

  let bodyHtml;
  if (!stats.studentsWithResults) {
    bodyHtml = '<p class="empty">No grades entered yet for this class.</p>';
  } else {
    bodyHtml = `<p class="hint">${stats.studentsWithResults} of ${stats.totalStudents} student(s) have results · `
      + `Class Average ${stats.classAverage.toFixed(1)} · Pass Rate ${stats.overallPassRate.toFixed(0)}%`
      + (stats.topStudent ? ` · Top: ${escapeHtml(stats.topStudent.student.name)} (Aggregate ${stats.topStudent.aggregate})` : '')
      + '</p>';
    bodyHtml += '<div class="table-scroll"><table class="grades-table"><thead><tr>'
      + '<th class="name-col">Subject</th><th>Avg</th><th>Highest</th><th>Lowest</th><th>Pass %</th></tr></thead><tbody>';
    stats.subjectStats.forEach(s => {
      if (!s.count) {
        bodyHtml += `<tr><td class="name-col">${escapeHtml(s.subject.name)}</td><td colspan="4">No data</td></tr>`;
        return;
      }
      bodyHtml += `<tr><td class="name-col">${escapeHtml(s.subject.name)}</td>`
        + `<td>${s.average.toFixed(1)}</td>`
        + `<td>${s.highest.value} (${escapeHtml(s.highest.studentName)})</td>`
        + `<td>${s.lowest.value} (${escapeHtml(s.lowest.studentName)})</td>`
        + `<td>${s.passRate.toFixed(0)}%</td></tr>`;
    });
    bodyHtml += '</tbody></table></div>';
  }

  wrap.innerHTML = `
    <div class="stats-header">
      <h3 class="subsection-title">Class Statistics</h3>
      <button id="statsToggleBtn" type="button" class="stats-toggle">${statsExpanded ? 'Hide' : 'Show'}</button>
    </div>
    <div class="stats-body" style="display:${statsExpanded ? 'block' : 'none'}">${bodyHtml}</div>
  `;
  document.getElementById('statsToggleBtn').addEventListener('click', () => {
    statsExpanded = !statsExpanded;
    renderClassStatistics();
  });
}

const reportAssetCheckBtn=document.getElementById('reportAssetCheckBtn');
if(reportAssetCheckBtn){reportAssetCheckBtn.addEventListener('click',async()=>{const classId=document.getElementById('reportsClassSelect')?.value||'',original=reportAssetCheckBtn.textContent;reportAssetCheckBtn.disabled=true;reportAssetCheckBtn.textContent='Checking report assets…';try{await runReportAssetCheck(classId);}catch(error){console.warn('Report Asset Check failed:',error);const wrap=document.getElementById('reportAssetCheckWrap');if(wrap){wrap.classList.remove('hidden');wrap.innerHTML=`<div class="report-asset-check-card warning"><strong>Report Asset Check</strong><p>Check failed: ${escapeHtml(error&&error.message?error.message:String(error||'Unknown error'))}</p></div>`;}}finally{reportAssetCheckBtn.disabled=false;reportAssetCheckBtn.textContent=original;}});}

document.getElementById('reportsClassSelect').addEventListener('change', () => {
  clearReportAssetCheck();
  const broadsheetPreview = document.getElementById('broadsheetPreview');
  broadsheetPreview.hidden = true;
  broadsheetPreview.innerHTML = '';
  const broadsheetViewBtn = document.getElementById('broadsheetViewBtn');
  broadsheetViewBtn.setAttribute('aria-expanded', 'false');
  broadsheetViewBtn.textContent = 'View broadsheet';
  renderReportsStudentList();
  renderClassStatistics();
});

/* ---------- Class broadsheet ---------- */
function currentBroadsheet() {
  const classId = document.getElementById('reportsClassSelect').value;
  if (!classId || !canPrintClassReports(classId)) throw new Error('Choose a class whose reports you can access.');
  const settings = DB.get(KEYS.settings, {});
  const term = settings.currentTerm || 'Term 1';
  const year = settings.currentYear || '';
  const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);
  const subjects = reportSubjectsForClass(classId, term, year);
  const results = computeClassResults(classId, term, year);
  const weights = gradingWeights(settings, term, year);
  const level = classSubjectSet(classId, term, year).level;
  const scheme = level === 'early-years' ? 'Nursery/KG A–E' : weights.class === 30 ? 'WAEC Grading (30/70)' : 'SBA Grading (50/50)';
  return { classInfo, subjects, results, term, year, scheme, schoolName: settings.schoolName || 'School' };
}

function broadsheetRows(data) {
  return data.results.map((result, index) => {
    const entries = new Map(result.entries.map(entry => [String(entry.subject.id), entry]));
    const scores = data.subjects.map(subject => {
      const entry = entries.get(String(subject.id));
      return entry ? `${Number(entry.total.toFixed(1))} (${entry.grade})` : '—';
    });
    const complete = result.entries.length === data.subjects.length && data.subjects.length > 0;
    return [index + 1, result.student.name, result.student.admissionId || '', ...scores,
      complete ? Number(result.avg.toFixed(1)) : '—',
      result.aggregate === null ? '—' : result.aggregate,
      result.position ? ordinal(result.position) : '—',
      `${result.entries.length}/${data.subjects.length}`];
  });
}

function broadsheetHtml(data, printMode = false) {
  const headers = ['#', 'Learner', 'Student ID', ...data.subjects.map(subject => subject.name), 'Average', 'Aggregate', 'Position', 'Complete'];
  const subjectWidth = data.subjects.length ? 40 / data.subjects.length : 0;
  const columns = `<col style="width:3%"><col style="width:18%"><col style="width:11%">${data.subjects.map(() => `<col style="width:${subjectWidth}%">`).join('')}<col style="width:8%"><col style="width:8%"><col style="width:7%"><col style="width:5%">`;
  const rows = broadsheetRows(data);
  const head = headers.map((header, index) => `<th scope="col" class="${index === 1 ? 'broadsheet-name' : ''}">${escapeHtml(header)}</th>`).join('');
  const body = rows.length ? rows.map(row => `<tr>${row.map((value, index) => {
    if (index === 1) return `<th scope="row" class="broadsheet-name">${escapeHtml(String(value))}</th>`;
    if (index >= 3 && index < 3 + data.subjects.length) {
      if (value === '—') return '<td class="broadsheet-missing" aria-label="Missing result">—<small>Missing</small></td>';
      const score = String(value).match(/^(.+) \(([^)]+)\)$/);
      return score ? `<td><strong class="broadsheet-score">${escapeHtml(score[1])}</strong><small>Grade ${escapeHtml(score[2])}</small></td>` : `<td>${escapeHtml(String(value))}</td>`;
    }
    return `<td>${escapeHtml(String(value))}</td>`;
  }).join('')}</tr>`).join('') : `<tr><td colspan="${headers.length}">No learners in this class.</td></tr>`;
  const completeCount = data.results.filter(result => data.subjects.length > 0 && result.entries.length === data.subjects.length).length;
  const table = `<table class="broadsheet-table"><colgroup>${columns}</colgroup><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  const tableContainer = printMode ? table : `<div class="broadsheet-scroll" tabindex="0" aria-label="Class broadsheet; scroll sideways to see all subjects">${table}</div>`;
  return `<div class="broadsheet-document" data-subject-count="${data.subjects.length}"><div class="broadsheet-heading"><span class="broadsheet-eyebrow">${escapeHtml(data.schoolName)}</span><h4>Class broadsheet</h4><p>${escapeHtml(data.classInfo?.name || 'Class')} · ${escapeHtml(data.term)} · ${escapeHtml(data.year)}</p><p class="broadsheet-scheme">${escapeHtml(data.scheme)}</p></div><div class="broadsheet-summary"><span><strong>${rows.length}</strong> learners</span><span><strong>${data.subjects.length}</strong> subjects</span><span><strong>${completeCount}</strong> complete</span></div>${tableContainer}<p class="hint">Subject scores are totals out of 100. “Missing” means a result is incomplete. Average appears when all subjects are complete; position also requires a valid aggregate.</p></div>`;
}

function broadsheetAction(callback) {
  try { callback(currentBroadsheet()); }
  catch (error) { alert(error.message || String(error)); }
}

document.getElementById('broadsheetViewBtn').addEventListener('click', event => broadsheetAction(data => {
  const preview = document.getElementById('broadsheetPreview');
  const opening = preview.hidden;
  preview.hidden = !opening;
  if (opening) preview.innerHTML = broadsheetHtml(data);
  event.currentTarget.setAttribute('aria-expanded', String(opening));
  event.currentTarget.textContent = opening ? 'Hide broadsheet' : 'View broadsheet';
}));

document.getElementById('broadsheetExportBtn').addEventListener('click', () => broadsheetAction(data => {
  const rows = [['#', 'Learner', 'Student ID', ...data.subjects.map(subject => subject.name), 'Average', 'Aggregate', 'Position', 'Complete'], ...broadsheetRows(data)];
  // Names and subject titles are user-entered; keep spreadsheet formulas inert.
  const safeCell = value => csvValue(typeof value === 'string' && /^[\s]*[=+@-]/.test(value) ? `'${value}` : value);
  const csv = rows.map(row => row.map(safeCell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${data.classInfo?.name || 'Class'}_${data.term}_${data.year}_Broadsheet.csv`.replace(/[^a-z0-9_.-]+/gi, '_');
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}));

document.getElementById('broadsheetPrintBtn').addEventListener('click', () => broadsheetAction(data => {
  const css = '@page{size:A4 landscape;margin:8mm}html,body{margin:0;padding:0}body{font:8pt Arial,sans-serif;color:#111}.broadsheet-heading{text-align:center;break-after:avoid;margin:0 0 3mm}.broadsheet-eyebrow{font-weight:700;text-transform:uppercase}.broadsheet-heading h4{font-size:15pt;margin:1mm 0}.broadsheet-heading p{margin:1mm 0}.broadsheet-summary{text-align:center;break-after:avoid;margin:0 0 3mm}.broadsheet-summary span{display:inline-block;margin:0 3mm}.broadsheet-table{width:100%;table-layout:fixed;border-collapse:collapse;font-size:7.5pt}.broadsheet-table th,.broadsheet-table td{border:1px solid #999;padding:1.5mm 1mm;text-align:center;vertical-align:middle;overflow-wrap:anywhere;line-height:1.15}.broadsheet-table thead th{background:#e9eee7}.broadsheet-table thead{display:table-header-group}.broadsheet-table tfoot{display:table-footer-group}.broadsheet-table tr{break-inside:avoid;page-break-inside:avoid}.broadsheet-name{text-align:left!important}.broadsheet-table small{display:block;font-size:6.5pt}.broadsheet-score{font-weight:700}.hint{font-size:7pt;margin:2mm 0 0}';
  printTableDocument('Class broadsheet', broadsheetHtml(data, true), css, 'Unable to open the broadsheet print dialog.');
}));

document.getElementById('generateAllBtn').addEventListener('click', event => runReportAction(event.currentTarget, async () => {
  const classId = document.getElementById('reportsClassSelect').value;
  if (!classId) { alert('Add a class first.'); return; }
  const settings = DB.get(KEYS.settings, {});
  const results = computeClassResults(classId, settings.currentTerm, settings.currentYear);
  if (!results.length) { alert('No students in this class.'); return; }
  const positions = computeSubjectPositions(classId, settings.currentTerm, settings.currentYear);
  const numOnRoll = studentsForClassYear(classId, settings.currentYear).length;
  const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);
  const remarksAll = DB.get(KEYS.remarks, {})[gradeKey(classId, settings.currentTerm, settings.currentYear)] || {};
  await generateBatchPDF(results, positions, numOnRoll, classInfo, remarksAll);
}));

/* ---------- CSV export ---------- */
function csvValue(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

document.getElementById('exportCsvBtn').addEventListener('click', () => {
  const classId = document.getElementById('reportsClassSelect').value;
  if (!classId) { alert('Add a class first.'); return; }
  const settings = DB.get(KEYS.settings, {});
  const simple = settings.reportLayout === 'simple';
  const results = computeClassResults(classId, settings.currentTerm, settings.currentYear);
  if (!results.length) { alert('No students in this class.'); return; }
  const positions = computeSubjectPositions(classId, settings.currentTerm, settings.currentYear);
  const subjects = reportSubjectsForClass(classId, settings.currentTerm, settings.currentYear);
  const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);

  const header = ['Name', 'ID'];
  subjects.forEach(sub => {
    if (simple) {
      header.push(`${sub.name} Score`, `${sub.name} Grade`, `${sub.name} Position`, `${sub.name} Remark`);
    } else {
      header.push(`${sub.name} Class`, `${sub.name} Exam`, `${sub.name} Total`, `${sub.name} Grade`, `${sub.name} Position`, `${sub.name} Remark`);
    }
  });
  header.push('Total Score', 'Aggregate', 'Class Position');

  const rows = [header];
  results.forEach(r => {
    const row = [r.student.name, r.student.admissionId || ''];
    subjects.forEach(sub => {
      const en = r.entries.find(e => e.subject.id === sub.id);
      const pos = positions[sub.id] && positions[sub.id][r.student.id];
      if (!en) {
        row.push(...(simple ? ['', '', '', ''] : ['', '', '', '', '', '']));
        return;
      }
      const posText = pos ? ordinal(pos.position) : '';
      if (simple) {
        row.push(en.total, en.grade, posText, en.remark);
      } else {
        row.push(en.classScaled, en.examScaled, en.total, en.grade, posText, en.remark);
      }
    });
    row.push(r.totalSum, r.aggregate !== null ? r.aggregate : '-', r.position ? ordinal(r.position) : '');
    rows.push(row);
  });

  const csv = rows.map(row => row.map(csvValue).join(',')).join('\r\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const namePart = (classInfo ? classInfo.name : 'class').replace(/[^a-z0-9]+/gi, '_');
  const termPart = (settings.currentTerm || '').replace(/[^a-z0-9]+/gi, '_');
  const yearPart = (settings.currentYear || '').replace(/[^a-z0-9]+/gi, '_');
  a.href = url;
  a.download = `${namePart}_${termPart}_${yearPart}_results.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});

/* ---------- Term History (browse past terms, start a new one) ---------- */

// Distinct {term, year} combinations that actually have saved grade or
// remarks data, newest first.
function getHistoryTermYearList() {
  const grades = DB.get(KEYS.grades, {});
  const remarks = DB.get(KEYS.remarks, {});
  const set = new Set();
  const collect = obj => Object.keys(obj).forEach(k => {
    const parts = k.split('__');
    if (parts.length === 3) set.add(parts[1] + '__' + parts[2]);
  });
  collect(grades);
  collect(remarks);
  return Array.from(set)
    .map(s => { const [term, year] = s.split('__'); return { term, year }; })
    .sort((a, b) => (b.year !== a.year ? b.year.localeCompare(a.year) : b.term.localeCompare(a.term)));
}

function renderHistoryTermYearSelect() {
  const sel = document.getElementById('historyTermYearSelect');
  const combos = getHistoryTermYearList();
  const prev = sel.value;
  if (!combos.length) {
    sel.innerHTML = '<option value="">No historical data yet</option>';
  } else {
    sel.innerHTML = combos.map(c => `<option value="${c.term}__${c.year}">${escapeHtml(c.term)} · ${escapeHtml(c.year)}</option>`).join('');
    if (combos.some(c => `${c.term}__${c.year}` === prev)) sel.value = prev;
  }
  renderHistoryClassSelect();
}

function renderHistoryClassSelect() {
  const termYear = document.getElementById('historyTermYearSelect').value;
  const sel = document.getElementById('historyClassSelect');
  if (!termYear) { sel.innerHTML = '<option value="">-</option>'; renderHistoryBody(); return; }
  const [term, year] = termYear.split('__');
  const classIds = new Set();
  const collect = obj => Object.keys(obj).forEach(k => {
    const parts = k.split('__');
    if (parts.length === 3 && parts[1] === term && parts[2] === year) classIds.add(parts[0]);
  });
  collect(DB.get(KEYS.grades, {}));
  collect(DB.get(KEYS.remarks, {}));
  const classes = getAccessibleClasses().filter(c => classIds.has(c.id));
  const prev = sel.value;
  sel.innerHTML = classes.length
    ? classes.map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')
    : '<option value="">No classes with data</option>';
  if (classes.some(c => c.id === prev)) sel.value = prev;
  renderHistoryBody();
}

function currentHistorySelection() {
  const termYear = document.getElementById('historyTermYearSelect').value;
  const classId = document.getElementById('historyClassSelect').value;
  if (!termYear || !classId) return null;
  const [term, year] = termYear.split('__');
  return { classId, term, year };
}

function historicalSettings(term, year) {
  return Object.assign({}, DB.get(KEYS.settings, {}), { currentTerm: term, currentYear: year });
}

function renderHistoryBody() {
  const sel = currentHistorySelection();
  const statsWrap = document.getElementById('historyStatsWrap');
  const list = document.getElementById('historyStudentList');
  if (!sel) {
    statsWrap.innerHTML = '';
    list.innerHTML = '<li class="empty">Pick a Term/Year and Class above to browse.</li>';
    return;
  }
  const { classId, term, year } = sel;
  const historyPrint=document.getElementById('historyGenerateAllBtn');if(historyPrint)historyPrint.classList.toggle('hidden',!canPrintClassReports(classId));
  const results = computeClassResults(classId, term, year);
  if (!results.length) {
    statsWrap.innerHTML = '';
    list.innerHTML = '<li class="empty">No students found for this class.</li>';
    return;
  }
  const stats = computeClassStatistics(classId, term, year);
  statsWrap.innerHTML = stats.studentsWithResults
    ? `<p class="hint">${stats.studentsWithResults} of ${stats.totalStudents} student(s) have results · `
      + `Class Average ${stats.classAverage.toFixed(1)} · Pass Rate ${stats.overallPassRate.toFixed(0)}%`
      + (stats.topStudent ? ` · Top: ${escapeHtml(stats.topStudent.student.name)} (Aggregate ${stats.topStudent.aggregate})` : '')
      + '</p>'
    : '<p class="empty">No grades recorded for this class in this term.</p>';

  list.innerHTML = '';
  results.forEach(r => {
    const li = document.createElement('li');
    li.innerHTML = `<div><strong>${escapeHtml(r.student.name)}</strong>
        <div class="meta">${r.entries.length} of ${r.subjectCount||r.entries.length} subject(s) · Avg ${r.entries.length ? r.avg.toFixed(1) : '—'}${r.entries.length ? (r.entries.length < r.subjectCount ? ' · Incomplete results' : '') : ' · No complete results yet'} · Position ${r.position ? ordinal(r.position) : '-'}</div></div>
      ${canPrintClassReports(classId)?`<div class="actions"><button class="gen" data-id="${r.student.id}">PDF</button></div>`:''}`;
    list.appendChild(li);
  });
  list.querySelectorAll('.gen').forEach(btn => {
    btn.addEventListener('click', () => runReportAction(btn, async () => {
      const result = results.find(r => r.student.id === btn.dataset.id);
      const settings = historicalSettings(term, year);
      const positions = computeSubjectPositions(classId, term, year);
      const numOnRoll = studentsForClassYear(classId, year).length;
      const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);
      const remarksAll = DB.get(KEYS.remarks, {})[gradeKey(classId, term, year)] || {};
      await generateSinglePDF(result, positions, numOnRoll, classInfo, remarksAll[result.student.id] || {}, settings);
    }));
  });
}

document.getElementById('historyTermYearSelect').addEventListener('change', renderHistoryClassSelect);
document.getElementById('historyClassSelect').addEventListener('change', renderHistoryBody);

document.getElementById('historyGenerateAllBtn').addEventListener('click', event => runReportAction(event.currentTarget, async () => {
  const sel = currentHistorySelection();
  if (!sel) { alert('Pick a Term/Year and Class first.'); return; }
  const { classId, term, year } = sel;
  const results = computeClassResults(classId, term, year);
  if (!results.length) { alert('No students in this class.'); return; }
  const settings = historicalSettings(term, year);
  const positions = computeSubjectPositions(classId, term, year);
  const numOnRoll = studentsForClassYear(classId, year).length;
  const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);
  const remarksAll = DB.get(KEYS.remarks, {})[gradeKey(classId, term, year)] || {};
  await generateBatchPDF(results, positions, numOnRoll, classInfo, remarksAll, settings);
}));

document.getElementById('historyExportCsvBtn').addEventListener('click', () => {
  const sel = currentHistorySelection();
  if (!sel) { alert('Pick a Term/Year and Class first.'); return; }
  const { classId, term, year } = sel;
  const settings = historicalSettings(term, year);
  const simple = settings.reportLayout === 'simple';
  const results = computeClassResults(classId, term, year);
  if (!results.length) { alert('No students in this class.'); return; }
  const positions = computeSubjectPositions(classId, term, year);
  const subjects = reportSubjectsForClass(classId, term, year);
  const classInfo = DB.get(KEYS.classes, []).find(c => c.id === classId);

  const header = ['Name', 'ID'];
  subjects.forEach(sub => {
    if (simple) header.push(`${sub.name} Score`, `${sub.name} Grade`, `${sub.name} Position`, `${sub.name} Remark`);
    else header.push(`${sub.name} Class`, `${sub.name} Exam`, `${sub.name} Total`, `${sub.name} Grade`, `${sub.name} Position`, `${sub.name} Remark`);
  });
  header.push('Total Score', 'Aggregate', 'Class Position');

  const rows = [header];
  results.forEach(r => {
    const row = [r.student.name, r.student.admissionId || ''];
    subjects.forEach(sub => {
      const en = r.entries.find(e => e.subject.id === sub.id);
      const pos = positions[sub.id] && positions[sub.id][r.student.id];
      if (!en) { row.push(...(simple ? ['', '', '', ''] : ['', '', '', '', '', ''])); return; }
      const posText = pos ? ordinal(pos.position) : '';
      if (simple) row.push(en.total, en.grade, posText, en.remark);
      else row.push(en.classScaled, en.examScaled, en.total, en.grade, posText, en.remark);
    });
    row.push(r.totalSum, r.aggregate !== null ? r.aggregate : '-', r.position ? ordinal(r.position) : '');
    rows.push(row);
  });

  const csv = rows.map(row => row.map(csvValue).join(',')).join('\r\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const namePart = (classInfo ? classInfo.name : 'class').replace(/[^a-z0-9]+/gi, '_');
  const termPart = term.replace(/[^a-z0-9]+/gi, '_');
  const yearPart = year.replace(/[^a-z0-9]+/gi, '_');
  a.href = url;
  a.download = `${namePart}_${termPart}_${yearPart}_results.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
});

// "Start New Term" just moves the current Term/Year forward. Classes,
// students and subjects are shared across every term already, so
// there's nothing to duplicate — grade entry for the new term starts
// blank automatically, and every past term stays saved and browsable
// above.
document.getElementById('startNewTermBtn').addEventListener('click', () => {
  if (!requireHeadTeacher('start a new term')) return;
  const newTerm = document.getElementById('newTermSelect').value;
  const newYear = document.getElementById('newTermYearInput').value.trim();
  if (!newYear) { alert('Enter the academic year for the new term.'); return; }
  const s = DB.get(KEYS.settings, {});
  const ok = confirm(`Set the current term to ${newTerm}, ${newYear}? Classes, students and subjects carry over automatically — grade entry for this new term will start blank.`);
  if (!ok) return;
  s.currentTerm = newTerm;
  s.currentYear = newYear;
  DB.set(KEYS.settings, s);
  auditAction('update', 'term', `${newTerm}__${newYear}`, `Started new term: ${newTerm}, ${newYear}`);
  loadSettingsForm();
  document.getElementById('newTermYearInput').value = '';
  renderHistoryTermYearSelect();
  alert(`Current term is now ${newTerm}, ${newYear}.`);
});

/* ---------- Phase 4: School Billing & Report Credits ---------- */
// Manual school-service payments are active. Legacy Paystack records remain available.
const BILLING_SUSPENDED = false;
const TEST_CREDIT_DEDUCTIONS = true;
function testCreditDeductionsEnabled() { return TEST_CREDIT_DEDUCTIONS && isBillingTestMode(); }
function reportBillingIsFree() { return BILLING_SUSPENDED && !testCreditDeductionsEnabled(); }
function hasSchoolAttendanceAccess() {
  if (!hasSchoolBillingAccount()) return false;
  const billing = DB.get(KEYS.billing, {});
  if(!isBillingTestMode()&&billing.complimentaryAccess?.active===true&&billing.complimentaryAccess.schoolId===currentSchoolId)return true;
  const legacy = billing[isBillingTestMode() ? 'testLifetimeLicence' : 'lifetimeLicence'], licence = billing[isBillingTestMode() ? 'testSchoolLicence' : 'schoolLicence'];
  if (legacy?.active === true && legacy.schoolId === currentSchoolId || licence?.active === true && licence.schoolId === currentSchoolId && Date.parse(licence.expiresAt) > Date.now()) return true;
  const account = DB.get(KEYS.billing, {});
  return account[isBillingTestMode() ? 'testAttendanceTerms' : 'attendanceTerms']?.[bwAllowanceKey()]?.active === true;
}
function hasSchoolReportPackage() {
  if (!hasSchoolBillingAccount()) return false;
  const account = DB.get(KEYS.billing, {}), yearly = account.reportYearLicence;
  if(account.complimentaryAccess?.active===true&&account.complimentaryAccess.schoolId===currentSchoolId)return true;
  return (yearly?.active === true && yearly.schoolId === currentSchoolId && Date.parse(yearly.expiresAt) > Date.now()) || account.reportTerms?.[bwAllowanceKey()]?.active === true;
}
function hasSchoolLifetimeLicence() {
  if (!hasSchoolBillingAccount()) return false;
  const account = DB.get(KEYS.billing, {});
  if (!isBillingTestMode() && hasSchoolReportPackage()) return true;
  const legacy = account[isBillingTestMode() ? 'testLifetimeLicence' : 'lifetimeLicence'];
  if (legacy?.active === true && legacy.schoolId === currentSchoolId) return true;
  const licence = account[isBillingTestMode() ? 'testSchoolLicence' : 'schoolLicence'];
  return licence?.active === true && licence.schoolId === currentSchoolId && typeof licence.expiresAt === 'string' && Date.parse(licence.expiresAt) > Date.now();
}
function schoolLicenceLabel() {
  const account = DB.get(KEYS.billing, {}), legacy = account[isBillingTestMode() ? 'testLifetimeLicence' : 'lifetimeLicence'];
  if (legacy?.active === true && legacy.schoolId === currentSchoolId) return 'Existing Lifetime School Licence';
  const licence = account[isBillingTestMode() ? 'testSchoolLicence' : 'schoolLicence'];
  if (!isBillingTestMode() && account.complimentaryAccess?.active===true && account.complimentaryAccess.schoolId===currentSchoolId) return 'Complimentary school access';
  if (!isBillingTestMode() && hasSchoolReportPackage()) { const yearly = account.reportYearLicence; return yearly?.active && yearly.schoolId === currentSchoolId && Date.parse(yearly.expiresAt) > Date.now() ? 'Yearly reports: expires ' + new Date(yearly.expiresAt).toLocaleDateString('en-GB') : 'Termly reports: current school term'; }
  return '3-year School Licence' + (licence?.schoolId === currentSchoolId && typeof licence.expiresAt === 'string' && Number.isFinite(Date.parse(licence.expiresAt)) ? ' · expires ' + new Date(licence.expiresAt).toLocaleDateString('en-GB') : '');
}
function reportBillingMessage() {
  if (hasSchoolLifetimeLicence()) return schoolLicenceLabel() + ': unlimited reports while active. Attendance is billed separately for termly and yearly report packages.';
  if (testCreditDeductionsEnabled()) return 'Test deductions enabled. Premium single reports use 1 test credit; class batches use 1 per report. Each school gets 10 free single Black & White reports per term, then 1 test credit per report. Live billing is disabled; no real money is charged.';
  return BILLING_SUSPENDED?'Live billing disabled. All report generation is free. No credits are deducted.':'Manual school payments are active. Premium reports and class batches use school credits; 10 single Black & White reports are free per school term.';
}
function isBillingTestMode() { return typeof manualPaymentsEnabled==='function'&&manualPaymentsEnabled()?false:String(window.PAYSTACK_PUBLIC_KEY || '').startsWith('pk_test_'); }
function pendingPaymentKey() { return `arc_pending_payment_${currentSchoolId}_${currentUid}`; }
function pendingPaymentReference() { return localStorage.getItem(pendingPaymentKey()) || ''; }
let checkoutBusy = false;
let verificationBusy = false;
const REPORT_CREDIT_PRICE_GHS = 0.20;
const BW_FREE_REPORT_LIMIT = 10;
const GUEST_BW_USAGE_KEY = 'arc_guest_bw_reports_used';
function bwAllowanceKey(settings = DB.get(KEYS.settings, {})) {
  return encodeURIComponent(JSON.stringify([String(settings.currentYear || '').trim(), String(settings.currentTerm || '').trim()]));
}
function bwFreeRemaining() {
  if (!currentUid && !currentSchoolId) return Math.max(0, BW_FREE_REPORT_LIMIT - Number(localStorage.getItem(GUEST_BW_USAGE_KEY) || 0));
  const account=DB.get(KEYS.billing, {});
  const usage = account[isBillingTestMode()?'testBwUsageByTerm':'bwUsageByTerm'] || {};
  return Math.max(0, BW_FREE_REPORT_LIMIT - Number(usage[bwAllowanceKey()] || 0));
}
const REPORT_CREDIT_PACKAGES = [
  { id: '10', credits: 10, amount: 2.00 },
  { id: '50', credits: 50, amount: 10.00 },
  { id: '100', credits: 100, amount: 20.00 },
  { id: '250', credits: 250, amount: 50.00 },
  { id: '500', credits: 500, amount: 100.00 },
  { id: '1000', credits: 1000, amount: 200.00 }
];

function billingFunctions() {
  if (!FIREBASE_ENABLED || !firebase.functions) throw new Error('Billing services are not available.');
  return firebase.functions();
}
function localBillingBalance() {
  const b = DB.get(KEYS.billing, { balance: 0 });
  return Math.max(0, Number(b.balance || 0));
}
function displayedBillingBalance() {
  const account = DB.get(KEYS.billing, {});
  return isBillingTestMode() ? Math.max(0, Number(account.testBalance || 0)) : localBillingBalance();
}
function setLocalBillingBalance(balance) {
  const b = DB.get(KEYS.billing, {});
  b.balance = Math.max(0, Number(balance || 0));
  b.currency = 'GHS';
  b.updatedAt = new Date().toISOString();
  DB.set(KEYS.billing, b);
}
async function refreshBillingAccount(silent = true) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !firebase.firestore) return null;
  const billingSchool = currentSchoolId;
  const billingUid = currentUid;
  try {
    const snap = await schoolRef().collection('billing').doc('account').get();
    if (currentSchoolId !== billingSchool || currentUid !== billingUid) return null;
    const data = snap.exists ? snap.data() : { balance: 0, currency: 'GHS' };
    setLocalBillingBalance(Number(data.balance || 0));
    const cachedAccount = DB.get(KEYS.billing, {});
    cachedAccount.testBalance = Math.max(0, Number(data.testBalance || 0));
    cachedAccount.testBwUsageByTerm = data.testBwUsageByTerm || {};
    cachedAccount.bwUsageByTerm = data.bwUsageByTerm || {};
    cachedAccount.testSchoolLicence = data.testSchoolLicence || null;
    cachedAccount.schoolLicence = data.schoolLicence || null;
    cachedAccount.reportYearLicence = data.reportYearLicence || null;
    cachedAccount.reportTerms = data.reportTerms || {};
    cachedAccount.complimentaryAccess = data.complimentaryAccess || null;
    cachedAccount.testLifetimeLicence = data.testLifetimeLicence || null;
    cachedAccount.lifetimeLicence = data.lifetimeLicence || null;
    cachedAccount.testAttendanceTerms = data.testAttendanceTerms || {};
    cachedAccount.attendanceTerms = data.attendanceTerms || {};
    DB.set(KEYS.billing, cachedAccount);
    return data;
  } catch (e) {
    if (!silent) alert('Unable to load the school billing balance: ' + (e.message || e));
    return null;
  }
}
function hasSchoolBillingAccount() {
  return !!(FIREBASE_ENABLED && currentSchoolId && currentUid);
}
function requireSchoolAccountForPaidFeature(actionText) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !currentUid) {
    alert(`Please sign in to your school account before ${actionText}.`);
    return false;
  }
  return true;
}
async function ensureCreditsAvailable(count = 1, actionText = 'continue') {
  if (!enforceGuestTrial()) return false;
  if (!currentUid && !requireSchoolAccountForPaidFeature(actionText)) return false;
  if (reportBillingIsFree()) return true;
  if (!requireSchoolAccountForPaidFeature(actionText)) return false;
  const balance = displayedBillingBalance();
  if (hasSchoolLifetimeLicence() || balance >= count) return true;
  await refreshBillingAccount(true);
  if (hasSchoolLifetimeLicence() || displayedBillingBalance() >= count) return true;
  alert(`This action requires ${count} report credit${count === 1 ? '' : 's'}. Your school currently has ${displayedBillingBalance()} credit${displayedBillingBalance() === 1 ? '' : 's'}. The Head Teacher can buy more from Billing & Credits.`);
  return false;
}
async function consumeReportCredits(count, requestId = crypto.randomUUID(), reportType = 'paid', classId) {
  if (!Number.isInteger(count) || count < 1) throw new Error('Invalid report credit count.');
  if (reportBillingIsFree()) return { balance: displayedBillingBalance(), suspended: true };
  if (!requireSchoolAccountForPaidFeature('generating report cards')) throw new Error('School account required.');
  if (!firebase.functions) throw new Error('Billing service is not available.');
  const fn = billingFunctions().httpsCallable('consumeReportCredits');
  const mode=isBillingTestMode()?'test':'live';
  const deductionSchool = currentSchoolId;
  const deductionUid = currentUid;
  let result;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { result = await fn({ count, requestId, mode, reportType, ...(classId?{classId}:{}) }); break; }
    catch (error) {
      if (attempt || !['functions/unavailable', 'functions/deadline-exceeded', 'functions/internal'].includes(error.code)) throw error;
    }
  }
  if (result.data?.mode !== mode) throw new Error('Unexpected credit deduction mode.');
  const balance = Number(result.data.balance);
  if (currentSchoolId === deductionSchool && currentUid === deductionUid) {
    const account = DB.get(KEYS.billing, {});
    account[mode==='test'?'testBalance':'balance'] = balance;
    if (result.data.allowanceKey && result.data.freeRemaining != null) {
      account[mode==='test'?'testBwUsageByTerm':'bwUsageByTerm'] = { ...(account[mode==='test'?'testBwUsageByTerm':'bwUsageByTerm'] || {}), [result.data.allowanceKey]: BW_FREE_REPORT_LIMIT - Number(result.data.freeRemaining) };
    }
    DB.set(KEYS.billing, account);
    renderReportCreditStatus();
  }
  auditAction('consume', 'report-credit', '', `Used ${result.data.consumed} report credits to generate ${count} report card(s).`);
  return result.data;
}
async function buyReportCredits(packageId) {
  if (typeof manualPaymentsEnabled==='function'&&manualPaymentsEnabled()){if(!isHeadTeacher())return;return renderManualSchoolBilling(document.getElementById('billingWrap'),String(packageId));}
  if (checkoutBusy) return;
  if (!isHeadTeacher()) { alert('Only the Head Teacher can purchase a plan or report credits for the school.'); return; }
  const pack = packageId === 'attendance' ? { id: 'attendance', amount: 50.00 } : packageId === 'three-year' ? { id: 'three-year', amount: 349.99 } : REPORT_CREDIT_PACKAGES.find(p => p.id === String(packageId));
  if (!pack) return;
  if (!window.PAYSTACK_PUBLIC_KEY) {
    alert('Payment is not configured yet. Add your Paystack public key to firebase-config.js, then reload SchoolHub.');
    return;
  }
  if (!firebase.functions || !window.PaystackPop) {
    alert('Payment services are still loading. Please refresh and try again.');
    return;
  }
  const btn = document.querySelector(`[data-buy-credits="${pack.id}"]`);
  checkoutBusy = true;
  const paymentSchool = currentSchoolId;
  const paymentUid = currentUid;
  const pendingKey = pendingPaymentKey();
  let popupStarted = false;
  if (btn) { btn.disabled = true; btn.textContent = 'Opening payment…'; }
  try {
    const init = await billingFunctions().httpsCallable('initializeReportCreditPurchase')({ packageId: pack.id });
    const data = init.data || {};
    if (!data.accessCode || !data.reference || data.mode !== 'test') throw new Error('A valid test checkout was not returned.');
    localStorage.setItem(pendingKey, data.reference);
    if (currentSchoolId !== paymentSchool || currentUid !== paymentUid) return;
    await renderBilling();
    const popup = new PaystackPop();
    popup.resumeTransaction(data.accessCode, {
      onSuccess: () => {
        checkoutBusy = false;
        if (currentSchoolId === paymentSchool && currentUid === paymentUid) verifyPendingCreditPayment(data.reference);
      },
      onCancel: () => { checkoutBusy = false; renderBilling(); },
      onError: () => { checkoutBusy = false; alert('Checkout could not open. Your payment reference is saved; use Verify Payment if you already paid.'); renderBilling(); }
    });
    popupStarted = true;
  } catch (e) {
    console.error('Credit purchase initialization failed:', e);
    alert(e.message || 'Unable to start payment.');
  } finally {
    if (!popupStarted) checkoutBusy = false;
    if (btn) { btn.disabled = false; btn.textContent = pack.id === 'attendance' ? 'Unlock Attendance' : pack.id === 'three-year' ? 'Buy 3-year Licence' : `Buy ${pack.credits}`; }
  }
}
async function verifyPendingCreditPayment(reference) {
  if (verificationBusy) return;
  reference = String(reference || pendingPaymentReference()).trim();
  if (!reference) { alert('No pending payment reference was found.'); return; }
  if (!isHeadTeacher()) { alert('Only the Head Teacher can verify a purchase.'); return; }
  verificationBusy = true;
  const paymentSchool = currentSchoolId;
  const paymentUid = currentUid;
  const pendingKey = pendingPaymentKey();
  try {
    const result = await billingFunctions().httpsCallable('verifyReportCreditPurchase')({ reference });
    if (!result.data?.credited) throw new Error('Payment has not been confirmed yet.');
    if (localStorage.getItem(pendingKey) === reference) localStorage.removeItem(pendingKey);
    if (currentSchoolId !== paymentSchool || currentUid !== paymentUid) return;
    if (result.data.mode !== 'test') setLocalBillingBalance(Number(result.data.balance || 0));
    auditAction('purchase', 'report-credit', reference, `Purchased report credits. Payment reference: ${reference}.`);
    await renderBilling();
    if (result.data.attendance) { alert('Attendance activated for the school term recorded at checkout. This is a test purchase; no real money was charged.'); return; }
    if (result.data.schoolLicence) { alert('3-year School Licence activated. Unlimited reports, attendance and updates are included until ' + new Date(result.data.expiresAt).toLocaleDateString('en-GB') + '. This is a test purchase; no real money was charged.'); return; }
    if (result.data.lifetime) { alert('Lifetime School Licence activated for your school. Unlimited reports, attendance and updates are included. This is a test purchase; no real money was charged.'); return; }
    alert(`Payment verified successfully. Your school now has ${Number(result.data?.balance || 0)} ${result.data.mode === 'test' ? 'test credits. No real money was charged' : 'report credits'}.`);
  } catch (e) {
    console.error('Payment verification failed:', e);
    alert(e.message || 'Payment could not be verified yet. If you just paid, wait a moment and try Verify Payment again.');
  } finally {
    verificationBusy = false;
  }
}
async function renderBilling() {
  const wrap = document.getElementById('billingWrap');
  if (!wrap) return;
  if(typeof manualPaymentsEnabled==='function'&&manualPaymentsEnabled())return renderManualSchoolBilling(wrap);
  if (BILLING_SUSPENDED && !isBillingTestMode()) {
    wrap.innerHTML = `<div class="billing-card"><h3>Billing &amp; Credits</h3><p class="hint">Billing and report credits are temporarily suspended while SchoolHub is being updated. No payment or credit is required during this period.</p></div>`;
    return;
  }
  if (!FIREBASE_ENABLED || !currentSchoolId) {
    wrap.innerHTML = `<div class="billing-card"><h3>School Billing</h3><p class="hint">Billing and report credits are available after you sign in to a school account.</p></div>`;
    return;
  }
  const billingSchool = currentSchoolId;
  await refreshBillingAccount(true);
  if (billingSchool !== currentSchoolId) return;
  const balance = displayedBillingBalance();
  const lifetime = hasSchoolLifetimeLicence();
  const school = DB.get(KEYS.settings, {}).schoolName || 'Your School';
  const head = isHeadTeacher();
  const pending = pendingPaymentReference();
  let recent = [];
  if (head) {
    try {
      const records = await schoolRef().collection('billingTransactions').where('uid', '==', currentUid).get();
      recent = records.docs.map(d => ({ reference: d.id, ...d.data() })).sort((a,b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0)).slice(0, 10);
    } catch (e) { console.warn('Payment history unavailable'); }
  }
  if (billingSchool !== currentSchoolId) return;
  wrap.innerHTML = `
    ${isBillingTestMode() ? `<div class="billing-note"><strong>Paystack test checkout</strong><span>No real money is charged. Test credits are separate from live credits. ${reportBillingMessage()}</span></div>` : ''}
    <div class="billing-summary-card">
      <div><span class="billing-kicker">${escapeHtml(school)}</span><h3>${lifetime ? escapeHtml(schoolLicenceLabel()) : 'Pay as you go'}</h3><p class="hint">${lifetime ? 'Unlimited reports for the whole school. Attendance and updates included.' : 'School-owned credits shared by authorized teachers.'}</p></div>
      <div class="billing-balance"><strong>${lifetime ? 'Unlimited' : balance}</strong><span>${lifetime ? 'school reports' : isBillingTestMode() ? 'test credits' : 'credits'}</span><small>${lifetime ? 'Attendance and updates included' : 'GH₵' + (balance * REPORT_CREDIT_PRICE_GHS).toFixed(2) + (isBillingTestMode() ? ' test value (no real money)' : ' remaining value')}</small></div>
    </div>
    <div class="billing-info-grid">
      <div class="billing-info-card"><strong>${testCreditDeductionsEnabled() ? 'Test credits' : BILLING_SUSPENDED ? 'Free' : 'GH₵0.20'}</strong><span>${testCreditDeductionsEnabled() ? '1 per premium single report or per report in a batch' : BILLING_SUSPENDED ? 'all report generation while billing is disabled' : 'per generated report card'}</span></div>
      <div class="billing-info-card"><strong>Free</strong><span>students, classes, grades and remarks</span></div>
      <div class="billing-info-card"><strong>Free preview</strong><span>report themes can be previewed before purchase</span></div>
    </div>
    <div class="billing-info-grid">
      <article class="billing-info-card"><h3>Pay as you go</h3><strong>GH₵0.20 per report</strong><p>Purchase report credits as needed. Attendance: GH₵50 per school term, shared by all teachers.</p>${hasSchoolAttendanceAccess() ? '<strong>Attendance included for this term</strong>' : head ? '<button type="button" class="btn-primary" data-buy-credits="attendance">Unlock Attendance · GH₵50 per term</button>' : '<p>Your Head Teacher manages attendance purchases.</p>'}</article>
      <article class="billing-info-card"><h3>3-year School Licence</h3><strong>GH₵349.99 for 3 years</strong><p>Unlimited reports and attendance for the whole school, including its teachers and updates, for three years from activation. Renew after expiry or use pay as you go.</p><p>The licence belongs to the school and stays with it when phones or Head Teachers change.</p>${lifetime ? '<strong>' + escapeHtml(schoolLicenceLabel()) + ' active for this school</strong>' : head ? '<button type="button" class="btn-primary" data-buy-credits="three-year">Buy 3-year Licence</button>' : '<p>Your Head Teacher can purchase this licence.</p>'}</article>
      <article class="billing-info-card"><h3>Lifetime School Licence</h3><strong>GH₵549.00 once</strong><p>New Lifetime purchases are disabled. Existing lifetime licences remain valid.</p><button type="button" class="btn-secondary" disabled aria-disabled="true">Lifetime purchases disabled</button></article>
    </div>
    ${head && !lifetime ? `<div class="billing-section"><div class="billing-section-head"><div><h3>Buy Report Credits</h3><p class="hint">The Head Teacher purchases credits for the whole school. Teachers never pay individually.</p></div></div><div class="billing-packages">${REPORT_CREDIT_PACKAGES.map(p => `<article class="billing-package"><strong>${p.credits}</strong><span>report credits</span><b>GH₵${p.amount.toFixed(2)}</b><small>GH₵0.20 each</small><button type="button" class="btn-primary" data-buy-credits="${p.id}">Buy ${p.credits}</button></article>`).join('')}</div></div>` : `<div class="billing-section"><h3>School Credits</h3><p class="hint">Your Head Teacher manages purchases for the school. ${BILLING_SUSPENDED ? reportBillingMessage() : "Your report generation uses the school's shared credit balance."}</p></div>`}
    ${head && pending ? `<div class="billing-pending"><strong>Payment pending</strong><span>Reference: ${escapeHtml(pending)}</span><button type="button" id="verifyBillingPaymentBtn" class="btn-primary">Verify Payment</button></div>` : ''}
    ${head && recent.length ? `<div class="billing-section"><h3>Recent payments</h3>${recent.map(p => `<div class="billing-pending"><span>${escapeHtml(p.reference)} · ${p.type === 'attendance_term' ? 'Attendance term · GH₵50.00 · ' : p.type === 'school_licence_3_year' ? '3-year School Licence · GH₵349.99 · ' : p.type === 'lifetime_licence' ? 'Existing Lifetime School Licence · GH₵549.00 · ' : Number(p.credits) + ' credits · '}${p.mode === 'test' ? 'test payment · ' : ''} ${escapeHtml(p.status)}</span><button type="button" class="btn-primary" data-verify-payment="${escapeHtml(p.reference)}">${p.status === 'credited' ? 'Check receipt' : 'Verify Payment'}</button></div>`).join('')}</div>` : ''}
    <div class="billing-note"><strong>How it works</strong><span>${BILLING_SUSPENDED ? reportBillingMessage() : 'One generated report card uses one credit. Printing or downloading that generated report does not charge another credit. Credits belong to the school and can be used by authorized teachers.'}</span></div>
  `;
  wrap.querySelectorAll('[data-buy-credits]').forEach(b => b.addEventListener('click', () => buyReportCredits(b.dataset.buyCredits)));
  wrap.querySelectorAll('[data-verify-payment]').forEach(b => b.addEventListener('click', () => verifyPendingCreditPayment(b.dataset.verifyPayment)));
  document.getElementById('verifyBillingPaymentBtn')?.addEventListener('click', () => verifyPendingCreditPayment());
}

/* ---------- PDF generation ---------- */
const INK = [22, 36, 28];
const GOLD = [162, 128, 33];
const RED_INK = [150, 55, 40];

// Looks up the assigned Class Teacher (per class) and Head Teacher (per
// school, from Setup) staff records, returning their names and uploaded
// signature images (if any) for use on the report card.
function reportPupilAttendance(student, settings, remarks) {
  const data = attendanceSummary(student.classId, settings.currentTerm, settings.currentYear);
  return data.records.length ? (data.summary[student.id]?.total || 0) : (remarks.attendance || 0);
}

function getStaffSignatures(classInfo, settings, resolvedAssets) {
  const staffList = DB.get(KEYS.staff, []);
  const classTeacherId = classInfo && classInfo.classTeacherId ? classInfo.classTeacherId : '';
  const headTeacherId = settings && settings.headTeacherId ? settings.headTeacherId : '';
  const classTeacher = classTeacherId ? staffList.find(s => s.id === classTeacherId) : null;
  const headTeacher = headTeacherId ? staffList.find(s => s.id === headTeacherId) : null;
  return {
    classTeacherName: (resolvedAssets && resolvedAssets.classTeacherName) || (classTeacher ? classTeacher.name : ''),
    classTeacherSignature: resolvedAssets && resolvedAssets.classTeacherSignature !== undefined
      ? resolvedAssets.classTeacherSignature : (classTeacher ? (classTeacher.signatureUrl || classTeacher.signature || '') : ''),
    headTeacherName: (resolvedAssets && resolvedAssets.headTeacherName) || (headTeacher ? headTeacher.name : ''),
    headTeacherSignature: resolvedAssets && resolvedAssets.headTeacherSignature !== undefined
      ? resolvedAssets.headTeacherSignature : (headTeacher ? (headTeacher.signatureUrl || headTeacher.signature || '') : '')
  };
}

function reportCompletenessNotes(result) {
  const completed = result.entries.length;
  const listed = Number.isInteger(result.subjectCount) ? Math.max(completed, result.subjectCount) : completed;
  const notes = [];
  if (completed < listed) notes.push('Subjects shown: ' + completed + ' of ' + listed + '. Only completed results available for this report are shown; other subject results are incomplete or unavailable.');
  if (result.missingComponents?.length) notes.push('Missing scores: ' + result.missingComponents.join('; ') + '. A blank score is not treated as zero.');
  if (result.aggregate === null) notes.push(result.earlyYears ? `Aggregate: - because all ${listed} selected nursery/KG subject results are not complete. No aggregate-based class position is assigned.` : 'Aggregate: - because fewer than six subject results are complete. No aggregate-based class position is assigned.');
  if (notes.length) notes.push('Please contact the school for clarification or an updated report.');
  return notes;
}

function drawReportPage(doc, result, settings, positions, numOnRoll, classInfo, studentRemarks, resolvedAssets) {
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const left = 12, right = pageWidth - 12, contentW = right - left;

  // AlatiphA SchoolHub PWA palette: teal/green primary, gold accent,
  // warm paper and white content surfaces. Avoid pure black in the report.
  const theme = getReportTheme(settings);
  const PRIMARY = theme.primary;
  const PRIMARY_DARK = theme.dark;
  const TEXT = theme.text;
  const GOLD = theme.accent;
  const PAPER = theme.paper;
  const LIGHT = theme.light;
  const PALE_GREEN = theme.pale;
  const MUTED = theme.muted;
  const RED = theme.red;
  const WHITE = theme.white;
  const RULE = theme.rule;
  const BORDERLESS = !!theme.borderless;
  // Shared PDF typography for every report theme. Dimensions below are in mm.
  const type = {cardTitle:9, cardLabel:9, cardValue:9, tableHeader:9,
    tableSubhead:8, tableBody:9.5, panelTitle:9, panelLabel:8.5,
    panelValue:9, legendTitle:7, legendBody:5.8, note:9, footer:8};
  const infoLabelW = 37;

  const setFill = c => doc.setFillColor(c[0], c[1], c[2]);
  const setText = c => doc.setTextColor(c[0], c[1], c[2]);
  const setDraw = c => doc.setDrawColor(c[0], c[1], c[2]);
  const safe = v => (v === undefined || v === null || v === '' ? '-' : String(v));

  // Page background.
  setFill(PAPER);
  doc.rect(0, 0, pageWidth, pageHeight, 'F');

  // Compact branded header. Year and term are intentionally NOT repeated here;
  // they are already shown in TERM SUMMARY.
  setFill(PRIMARY_DARK);
  doc.roundedRect(left, 8, contentW, theme.headerH, theme.headerRadius, theme.headerRadius, 'F');
  setFill(GOLD);
  doc.roundedRect(left, 8 + theme.headerH - 3, contentW, 3, 1.5, 1.5, 'F');

  const logoImage = resolvedAssets && resolvedAssets.logo !== undefined ? resolvedAssets.logo : settings.logo;
  const photoImage = resolvedAssets && resolvedAssets.photo !== undefined ? resolvedAssets.photo : result.student.photo;

  if (logoImage) {
    try { doc.addImage(logoImage, 'PNG', left + 5, 12, 27, 27); }
    catch (e) { try { doc.addImage(logoImage, 'JPEG', left + 5, 12, 27, 27); } catch (e2) {} }
  }

  if (photoImage) {
    const pw = 25, ph = 30;
    try { doc.addImage(photoImage, 'PNG', right - pw - 5, 11, pw, ph); }
    catch (e) { try { doc.addImage(photoImage, 'JPEG', right - pw - 5, 11, pw, ph); } catch (e2) {} }
    // Student photo is intentionally borderless so no gold frame competes with the portrait.
  }

  const schoolName = (settings.schoolName && settings.schoolName.trim()) ? settings.schoolName.trim() : 'School Name Not Set';
  const headerCenter = pageWidth / 2;

  // Header hierarchy: School identity is grouped together at the top;
  // report identity is visually separated below it. The header height is
  // intentionally unchanged so the rest of the report keeps its layout.
  setText(WHITE);
  doc.setFont('helvetica', 'bold');
  let schoolFontSize = 15;
  doc.setFontSize(schoolFontSize);
  while (schoolFontSize > 10 && doc.getTextWidth(schoolName) > contentW - 70) doc.setFontSize(--schoolFontSize);
  const schoolLines = doc.splitTextToSize(schoolName, contentW - 70).slice(0, 2);
  doc.text(schoolLines, headerCenter, schoolLines.length > 1 ? 15.5 : 18.5, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  const contact = [settings.address, settings.email].filter(Boolean).join('  •  ');
  if (contact) {
    const contactWidth = contentW - 70;
    while (doc.getFontSize() > 7.5 && doc.getTextWidth(contact) > contactWidth) doc.setFontSize(doc.getFontSize() - .2);
    doc.text(doc.splitTextToSize(contact, contactWidth)[0], headerCenter, schoolLines.length > 1 ? 25 : 23.5, { align: 'center' });
  }

  // Subtle divider keeps the school identity and report identity distinct.
  setDraw([210, 235, 229]);
  doc.setLineWidth(0.35);
  doc.line(headerCenter - 34, 26.5, headerCenter + 34, 26.5);

  // Larger report title, with the SchoolHub descriptor immediately beneath it.
  setText(WHITE);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11.5);
  doc.text('TERMINAL REPORT CARD', headerCenter, 32.5, { align: 'center' });
  setText([230, 245, 240]);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8);
  doc.text('AlatiphA SchoolHub  •  Efficient School Management', headerCenter, 38, { align: 'center' });

  // Reusable compact two-column card. Values are constrained to the card so
  // long IDs, class names and totals can never spill outside the container.
  const cardY = 52, cardH = 38, gap = 4, cardW = (contentW - gap) / 2;
  function card(x, title, rows, width = cardW) {
    setFill(WHITE); doc.roundedRect(x, cardY, width, cardH, 2.5, 2.5, 'F');
    if (!BORDERLESS) { setDraw(RULE); doc.setLineWidth(0.25); doc.roundedRect(x, cardY, width, cardH, theme.cardRadius, theme.cardRadius, 'S'); }
    setFill(PRIMARY); doc.roundedRect(x, cardY, width, 8, 2.5, 2.5, 'F');
    doc.rect(x, cardY + 5.5, width, 2.5, 'F');
    setText(WHITE); doc.setFont('helvetica', 'bold'); doc.setFontSize(type.cardTitle); doc.text(title, x + 4, cardY + 5.5);

    const labelW = 31;
    const valueX = x + 4 + labelW;
    const valueW = width - labelW - 8;
    let yy = cardY + 14;
    rows.forEach((r, index) => {
      doc.setFont('helvetica', 'bold'); doc.setFontSize(type.cardLabel); setText(PRIMARY_DARK);
      doc.text(r[0], x + 4, yy);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(type.cardValue); setText(TEXT);
      const lines = doc.splitTextToSize(safe(r[1]), valueW);
      const wrapped = index === 0 || r[0] === 'Class:' ? lines.slice(0, 2) : lines.slice(0, 1);
      doc.text(wrapped, valueX, yy);
      yy += wrapped.length > 1 ? 9 : 6.5;
    });
  }

  card(left, 'STUDENT INFORMATION', [
    ['Name:', result.student.name],
    ['Roll / ID:', result.student.admissionId || result.student.id || '-'],
    ['Class:', classInfo ? classInfo.name : ''],
    ['Position:', result.position ? ordinal(result.position) : '-']
  ]);
  card(left + cardW + gap, 'TERM SUMMARY', [
    ['Academic Year:', settings.currentYear || '-'],
    ['Term:', settings.currentTerm || '-'],
    ['Total Score:', result.totalSum],
    ['Aggregate:', result.aggregate !== null ? result.aggregate : '-']
  ]);

  const simple = settings.reportLayout === 'simple';
  const tableY = cardY + cardH + 3;
  const headers = simple
    ? ['Subject', 'Score', 'Grade', 'Position', 'Remark']
    : ['Subject', ['Class', `(${gradingWeights(settings, settings.currentTerm, settings.currentYear).class}%)`], ['Exam', `(${gradingWeights(settings, settings.currentTerm, settings.currentYear).exam}%)`], ['Total', '(100%)'], 'Grade', 'Position', 'Remark'];
  const baseColW = simple ? [58, 22, 20, 23, 57] : [48, 20, 20, 21, 16, 19, 36];
  const baseTableW = baseColW.reduce((a, b) => a + b, 0);
  const tableW = contentW;
  const tableScale = tableW / baseTableW;
  const colW = baseColW.map(w => w * tableScale);
  const colX = [left];
  colW.forEach(w => colX.push(colX[colX.length - 1] + w));
  const headerH = simple ? 10 : 13.5;
  // Reserve a readable parent note above the footer when results are incomplete.
  const observations = result.earlyYears && studentRemarks.observations && typeof studentRemarks.observations === 'object'
    ? ['Communication', 'Participation', 'Independence'].map(label => [label, String(studentRemarks.observations[label.toLowerCase()] || '').trim().slice(0, 160)]).filter(([, value]) => value)
    : [];
  const parentNotes = [
    ...reportCompletenessNotes(result),
    ...observations.map(([label, value]) => `${label}: ${value}`)
  ];
  doc.setFont('helvetica', 'normal'); doc.setFontSize(type.panelValue);
  const teacherComment = String(studentRemarks.comment || '').trim();
  const commentNeedsNote = teacherComment && doc.splitTextToSize(teacherComment, (contentW - 4) / 2 - infoLabelW - 8).length > 2;
  if (commentNeedsNote) parentNotes.push(`Teacher's comment: ${teacherComment}`);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(type.note);
  const parentNoteLines = parentNotes.flatMap(note => doc.splitTextToSize(note, contentW - 8));
  const centerCols = simple ? [1,2,3] : [1,2,3,4,5];
  const drawSubjectHeader = top => {
    setFill(PRIMARY); doc.roundedRect(left, top, tableW, headerH, 2.5, 2.5, 'F');
    doc.rect(left, top + headerH - 2.5, tableW, 2.5, 'F');
    setText(WHITE); doc.setFont('helvetica', 'bold'); doc.setFontSize(type.tableHeader);
    headers.forEach((h, i) => {
      const cx = colX[i] + colW[i] / 2;
      if (Array.isArray(h)) {
        doc.text(h[0], cx, top + 5, { align: 'center' });
        doc.setFontSize(type.tableSubhead); doc.text(h[1], cx, top + 10.5, { align: 'center' }); doc.setFontSize(type.tableHeader);
      } else doc.text(h, cx, top + (simple ? 6.5 : 8), { align: 'center' });
    });
  };
  drawSubjectHeader(tableY);
  // Let subject rows use the page. Move the summary together to a continuation
  // page when it will not fit, instead of leaving a large blank area on each page.
  const infoH = 42, legendH = theme.legendH, signatureH = 18, summaryGap = 3;
  const tableBottom = pageHeight - theme.footerH - 8;
  let y = tableY + headerH;
  result.entries.forEach((en, idx) => {
    const weak = result.earlyYears ? en.grade === 'E' : en.grade >= 7;
    const pos = positions[en.subject.id] && positions[en.subject.id][result.student.id];
    const values = simple
      ? [en.subject.name, en.total, en.grade, pos ? ordinal(pos.position) : '-', en.remark]
      : [en.subject.name, en.classScaled, en.examScaled, en.total, en.grade, pos ? ordinal(pos.position) : '-', en.remark];
    doc.setFont('helvetica', 'normal'); doc.setFontSize(type.tableBody);
    const nameLines = doc.splitTextToSize(safe(values[0]), colW[0] - 5);
    const remarkIndex = values.length - 1;
    const remarkLines = doc.splitTextToSize(safe(values[remarkIndex]), colW[remarkIndex] - 5);
    const lineStep = 3.7;
    const rowH = Math.max(7.5, 2.8 + Math.max(nameLines.length, remarkLines.length) * lineStep);
    if (y + rowH > tableBottom) {
      drawReportFooter(); doc.addPage();
      setFill(PAPER); doc.rect(0, 0, pageWidth, pageHeight, 'F');
      setText(PRIMARY_DARK); doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
      doc.text(`${safe(result.student.name)} · subject results continued`, left, 15);
      drawSubjectHeader(20); y = 20 + headerH;
    }
    setFill(idx % 2 === 0 ? WHITE : LIGHT);
    doc.rect(left, y, tableW, rowH, 'F');
    if (!BORDERLESS) { setDraw(RULE); doc.setLineWidth(0.22); doc.rect(left, y, tableW, rowH);
      for (let i = 1; i < colX.length - 1; i++) doc.line(colX[i], y, colX[i], y + rowH); }
    doc.setFont('helvetica', 'normal'); doc.setFontSize(type.tableBody); setText(TEXT);
    values.forEach((v, i) => {
      const center = centerCols.includes(i);
      if (i === (simple ? 2 : 4) && weak) setText(RED);
      if (center) doc.text(safe(v), colX[i] + colW[i] / 2, y + rowH / 2 + 1.2, { align: 'center' });
      else {
        const lines = i === 0 ? nameLines : remarkLines;
        const firstBaseline = y + (rowH - (lines.length - 1) * lineStep) / 2 + 1.2;
        lines.forEach((line, lineIndex) => doc.text(line, colX[i] + 2.5, firstBaseline + lineIndex * lineStep));
      }
      setText(TEXT);
    });
    y += rowH;
  });

  const summaryH = summaryGap + infoH + summaryGap + signatureH + summaryGap + legendH;
  if (y + summaryH > pageHeight - theme.footerH - 4) {
    drawReportFooter(); doc.addPage();
    setFill(PAPER); doc.rect(0, 0, pageWidth, pageHeight, 'F');
    setText(PRIMARY_DARK); doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
    doc.text(`${safe(result.student.name)} · report summary`, left, 15);
    y = 20;
  }
  // School Information and Learner Profile use a fixed label/value grid.
  // This prevents long labels or values from crossing the panel boundary.
  y += summaryGap;
  const infoY = y, infoGap = 4, infoW = (contentW - infoGap) / 2;
  function infoPanel(x, title, rows) {
    setFill(WHITE); doc.roundedRect(x, infoY, infoW, infoH, theme.cardRadius, theme.cardRadius, 'F');
    if (!BORDERLESS) { setDraw(RULE); doc.setLineWidth(0.25); doc.roundedRect(x, infoY, infoW, infoH, theme.cardRadius, theme.cardRadius, 'S'); }
    setFill(PRIMARY); doc.roundedRect(x, infoY, infoW, 8, 2.5, 2.5, 'F'); doc.rect(x, infoY + 5.5, infoW, 2.5, 'F');
    setText(WHITE); doc.setFont('helvetica','bold'); doc.setFontSize(type.panelTitle); doc.text(title, x + 4, infoY + 5.5);

    const labelW = infoLabelW;
    const valueX = x + 4 + labelW;
    const valueW = infoW - labelW - 8;
    let yy = infoY + 13;
    rows.forEach(r => {
      doc.setFont('helvetica','bold'); doc.setFontSize(type.panelLabel); setText(PRIMARY_DARK); doc.text(r[0], x + 4, yy);
      doc.setFont('helvetica','normal'); doc.setFontSize(type.panelValue); setText(TEXT);
      const lines = doc.splitTextToSize(safe(r[1]), valueW);
      doc.text(r[0] === "Teacher's Comment:" ? lines.slice(0, 2) : lines.slice(0, 1), valueX, yy);
      yy += 6;
    });
  }

  const attOutOf = calculateTimesOpen(settings.currentTerm, settings.currentYear) || settings.attendanceOutOf || '-';
  infoPanel(left, 'SCHOOL INFORMATION', [
    ['Attendance:', `${reportPupilAttendance(result.student, settings, studentRemarks)} out of ${attOutOf}`],
    ['Number on Roll:', numOnRoll],
    ['Promoted/Repeated:', studentRemarks.promoted || '-'],
    ['Fees Due:', `GH¢ ${studentRemarks.feesDue || '0.00'}`],
    ['Next Term Begins:', settings.nextTermBegins || '-']
  ]);
  infoPanel(left + infoW + infoGap, result.earlyYears ? 'NURSERY / KG PROFILE' : 'LEARNER PROFILE', result.earlyYears ? [
    ['Communication:', observations.some(([label]) => label === 'Communication') ? 'See notes below' : '-'],
    ['Participation:', observations.some(([label]) => label === 'Participation') ? 'See notes below' : '-'],
    ['Independence:', observations.some(([label]) => label === 'Independence') ? 'See notes below' : '-'],
    ["Teacher's Comment:", commentNeedsNote ? 'See full comment below' : studentRemarks.comment || '-']
  ] : [
    ['Conduct/Character:', studentRemarks.conduct || '-'],
    ['Attitude:', studentRemarks.attitude || '-'],
    ['Interest:', studentRemarks.interest || '-'],
    ["Teacher's Comment:", commentNeedsNote ? 'See full comment below' : studentRemarks.comment || '-']
  ]);
  y = infoY + infoH + summaryGap;

  // Three equal-width signature/date cards, arranged symmetrically:
  // Class Teacher | Date of Issue | Head Teacher.
  // Signature cards remain WHITE because uploaded signature images normally
  // have white backgrounds, while the Head Teacher card sits on the right.
  const sig = getStaffSignatures(classInfo, settings, resolvedAssets);
  const sigGap = 5, sigW = (contentW - (sigGap * 2)) / 3;
  const sigY = y, sigH = signatureH;
  function signatureBox(x, title, image) {
    setFill(WHITE); doc.roundedRect(x, sigY, sigW, sigH, theme.cardRadius, theme.cardRadius, 'F');
    if (!BORDERLESS) { setDraw(RULE); doc.setLineWidth(0.25); doc.roundedRect(x, sigY, sigW, sigH, theme.cardRadius, theme.cardRadius, 'S'); }
    if (image) {
      try { doc.addImage(image, 'PNG', x + sigW/2 - 18, sigY + 1, 36, 9); }
      catch (e) { try { doc.addImage(image, 'JPEG', x + sigW/2 - 18, sigY + 1, 36, 9); } catch (e2) {} }
    }
    setDraw(PRIMARY); doc.setLineWidth(0.35); doc.line(x + 12, sigY + 11.8, x + sigW - 12, sigY + 11.8);
    setText(PRIMARY_DARK); doc.setFont('helvetica','bold'); doc.setFontSize(8); doc.text(title, x + sigW/2, sigY + 16.5, {align:'center'});
  }
  signatureBox(left, 'CLASS TEACHER', sig.classTeacherSignature);

  const dateX = left + sigW + sigGap;
  setFill(WHITE); doc.roundedRect(dateX, sigY, sigW, sigH, theme.cardRadius, theme.cardRadius, 'F');
  if (BORDERLESS) { setFill(PALE_GREEN); doc.rect(dateX, sigY, sigW, 1, 'F'); } else { setDraw(GOLD); doc.setLineWidth(0.5); doc.roundedRect(dateX, sigY, sigW, sigH, theme.cardRadius, theme.cardRadius, 'S'); }
  setText(PRIMARY_DARK); doc.setFont('helvetica','bold'); doc.setFontSize(8); doc.text('DATE OF ISSUE', dateX + sigW/2, sigY + 7, {align:'center'});
  doc.setFont('helvetica','normal'); doc.setFontSize(8); doc.text(new Date().toLocaleDateString(), dateX + sigW/2, sigY + 12.5, {align:'center'});
  setText(GOLD); doc.setFont('helvetica','bold'); doc.setFontSize(7.5); doc.text('SchoolHub', dateX + sigW/2, sigY + 17, {align:'center'});

  signatureBox(dateX + sigW + sigGap, 'HEAD TEACHER', sig.headTeacherSignature);

  // Two-line grading and remarks guides, deliberately compact so each fits
  // completely inside its container.
  y = sigY + sigH + summaryGap;
  const legendGap = 4, legendW = (contentW - legendGap) / 2;
  function legendBox(x, title, lines) {
    setFill(WHITE); doc.roundedRect(x, y, legendW, legendH, theme.cardRadius, theme.cardRadius, 'F');
    if (!BORDERLESS) { setDraw(RULE); doc.setLineWidth(0.25); doc.roundedRect(x, y, legendW, legendH, theme.cardRadius, theme.cardRadius, 'S'); }
    setFill(PRIMARY); doc.roundedRect(x, y, legendW, 6.5, 2.5, 2.5, 'F'); doc.rect(x, y + 4, legendW, 2.5, 'F');
    setText(WHITE); doc.setFont('helvetica','bold'); doc.setFontSize(type.legendTitle); doc.text(title, x + 4, y + 4.5);
    let yy = y + 11;
    lines.forEach(line => { doc.setFont('helvetica','normal'); doc.setFontSize(type.legendBody); setText(TEXT); doc.splitTextToSize(line, legendW - 8).forEach(part => { doc.text(part, x + 4, yy); yy += 5; }); });
  }
  if (result.earlyYears) {
    legendBox(left, 'NURSERY / KG SCHOOL SCALE', [
      '80-100 A Excellent   70-79 B Very Good   60-69 C Good',
      '50-59 D Pass   0-49 E Needs Improvement'
    ]);
    legendBox(left + legendW + legendGap, 'ABOUT THIS SCALE', [
      'School-defined numeric scale for Nursery / KG.',
      'Not the official NaCCA KG assessment scale.'
    ]);
  } else if (gradingWeights(settings, settings.currentTerm, settings.currentYear).class === 30) {
    setFill(WHITE); doc.roundedRect(left, y, contentW, legendH, theme.cardRadius, theme.cardRadius, 'F');
    if (!BORDERLESS) { setDraw(RULE); doc.setLineWidth(0.25); doc.roundedRect(left, y, contentW, legendH, theme.cardRadius, theme.cardRadius, 'S'); }
    setFill(PRIMARY); doc.roundedRect(left, y, contentW, 6.5, 2.5, 2.5, 'F'); doc.rect(left, y + 4, contentW, 2.5, 'F');
    setText(WHITE); doc.setFont('helvetica', 'bold'); doc.setFontSize(6.8);
    doc.text('WAEC-STYLE SCHOOL SCALE - NOT OFFICIAL WAEC GRADE BOUNDARIES', left + 4, y + 4.5);
    const columnW = contentW / 3;
    WAEC_STYLE_BANDS.forEach((band, index) => {
      const column = index % 3, row = Math.floor(index / 3);
      setText(TEXT); doc.setFont('helvetica', 'normal'); doc.setFontSize(6.2);
      doc.text(`${band.grade}   ${band.min}-${band.max}   ${band.label}`, left + 4 + column * columnW, y + 9.7 + row * 3.1);
    });
  } else {
    legendBox(left, 'GRADING SCALE', [
      '80-100 = 1   75-79 = 2   70-74 = 3   65-69 = 4   60-64 = 5',
      '50-59 = 6    45-49 = 7   40-44 = 8   0-39 = 9'
    ]);
    legendBox(left + legendW + legendGap, 'REMARKS GUIDE', [
      '80-100 Highly Proficient   54-79 Proficient',
      '46-53 Approaching Proficiency   40-45 Developing   0-39 Emerging'
    ]);
  }

  if (parentNoteLines.length) {
    let remaining = parentNoteLines.slice();
    let noteY = y + legendH + 4;
    const noteTitle = observations.length
      ? (parentNotes.length > observations.length ? 'NURSERY / KG OBSERVATIONS & REPORT NOTES' : 'NURSERY / KG OBSERVATIONS')
      : 'NOTE TO PARENTS / GUARDIANS';
    while (remaining.length) {
      const available = pageHeight - theme.footerH - 4 - noteY;
      if (available < 16) {
        drawReportFooter(); doc.addPage();
        setFill(PAPER); doc.rect(0, 0, pageWidth, pageHeight, 'F');
        setText(TEXT); doc.setFont('helvetica', 'bold'); doc.setFontSize(10);
        doc.text('Report note: ' + result.student.name, left, 16);
        noteY = 22;
        continue;
      }
      const count = Math.min(remaining.length, Math.max(1, Math.floor((available - 10) / 4.2)));
      const lines = remaining.splice(0, count);
      const height = 10 + lines.length * 4.2;
      setFill(WHITE); doc.roundedRect(left, noteY, contentW, height, 2, 2, 'F');
      setDraw(RULE); doc.setLineWidth(0.25); doc.roundedRect(left, noteY, contentW, height, 2, 2, 'S');
      setText(PRIMARY_DARK); doc.setFont('helvetica', 'bold'); doc.setFontSize(8);
      doc.text(noteTitle + (remaining.length ? ' (continued)' : ''), left + 4, noteY + 5.5);
      setText(TEXT); doc.setFont('helvetica', 'normal'); doc.setFontSize(type.note);
      lines.forEach((line, index) => doc.text(line, left + 4, noteY + 9 + index * 4.2));
      noteY += height + 4;
    }
  }

  drawReportFooter();
  function drawReportFooter() {
  // Compact footer branding.
  const footerH = theme.footerH;
  const footerY = pageHeight - footerH;
  setFill(PRIMARY_DARK); doc.rect(0, footerY, pageWidth, footerH, 'F');
  setFill(GOLD); doc.rect(0, footerY, pageWidth, theme.footerAccent, 'F');
  setText(PAPER); doc.setFont('helvetica','normal'); doc.setFontSize(type.footer);
  // Center in the usable band below the accent, for every theme's footer height.
  const footerTextY = footerY + theme.footerAccent + (footerH - theme.footerAccent) / 2;
  doc.text('Phone: +233243443688', left, footerTextY, {baseline:'middle'});
  doc.setFont('helvetica','bold'); doc.text('Designed with AlatiphA SchoolHub', pageWidth / 2, footerTextY, {align:'center',baseline:'middle'});
  doc.setFont('helvetica','normal'); doc.text('Email: alatipha@ymail.com', right, footerTextY, {align:'right',baseline:'middle'});
  }
}

async function storageRefToDataUrl(ref) {
  if (!ref) return '';
  const result = await downloadCloudImageDataUrl({sourceUrl: 'gs://' + ref.bucket + '/' + ref.fullPath});
  return result.data;
}

// jsPDF is deliberately fed PNG data URLs. Firebase Storage may contain JPG,
// JPEG, WEBP, GIF, HEIC-derived browser formats, or other image MIME types.
// Returning the original data URL and then forcing addImage(..., 'PNG') is not
// safe because the declared MIME type and the jsPDF decoder can disagree.
// Normalize the already-downloaded image through a browser Image + canvas.
async function normalizeReportImage(dataUrl) {
  if (!dataUrl || !/^data:image\//i.test(String(dataUrl))) return '';
  const value = String(dataUrl);

  // PNG is already exactly what the report renderer expects.
  if (/^data:image\/png[;,]/i.test(value)) return value;

  return await new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (!width || !height) throw new Error('Image has no usable dimensions.');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Could not create image canvas.');
        ctx.drawImage(img, 0, 0, width, height);
        const png = canvas.toDataURL('image/png');
        if (!png || png === 'data:,') throw new Error('Could not convert image to PNG.');
        resolve(png);
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Browser could not decode the report image.'));
    img.src = value;
  });
}

async function reportImageToDataUrl(source) {
  if (!source) return '';
  const value = String(source);

  if (/^data:image\//i.test(value)) {
    try {
      return await normalizeReportImage(value);
    } catch (err) {
      console.warn('Report data image normalization failed:', err);
      return '';
    }
  }

  // Cloud images always pass current school, bucket and account checks.
  if (!/^blob:/i.test(value)) {
    try {
      const result = await downloadCloudImageDataUrl({
        storagePath: /^(https?:|gs:)/i.test(value) ? '' : value.replace(/^\/+/, ''),
        sourceUrl: /^(https?:|gs:)/i.test(value) ? value : ''
      });
      return result.data;
    } catch (err) {
      console.warn('Authenticated report image read failed:', err);
      return '';
    }
  }
  // Blob URLs refer to images already held locally by this page.
  try {
    const response = await fetch(value);
    if (!response.ok) return '';
    return await normalizeReportImage(await blobToDataUrlForSync(await response.blob()));
  } catch (err) {
    console.warn('Local report image read failed:', err);
  }

  return '';
}

async function findStorageAssetDataUrl(folderPath, prefixes) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !folderPath) return '';
  try {
    const ref = firebase.storage().ref(folderPath);
    const result = await ref.listAll();
    const list = Array.isArray(prefixes) ? prefixes : [prefixes];
    const item = result.items.find(it => list.some(prefix => prefix && String(it.name).indexOf(String(prefix)) === 0));
    return item ? await storageRefToDataUrl(item) : '';
  } catch (err) {
    console.warn('Report Storage lookup failed:', folderPath, err);
    return '';
  }
}

async function resolveReportAsset(primarySource, fallbackFolder, fallbackPrefixes) {
  if (primarySource) {
    const data = await reportImageToDataUrl(primarySource);
    if (data) return data;
  }
  return findStorageAssetDataUrl(fallbackFolder, fallbackPrefixes);
}

async function reportImageManifestDescriptor(kind, id) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !kind || !id) return null;
  try {
    let snap;
    try { snap = await imageAssetRef(kind, id).get({ source: 'server' }); }
    catch (e) { snap = await imageAssetRef(kind, id).get(); }
    if (!snap || !snap.exists) return null;
    const value = snap.data() || {};
    if (!value.storagePath && !value.sourceUrl) return null;
    return { storagePath: String(value.storagePath || ''), sourceUrl: String(value.sourceUrl || '') };
  } catch (e) {
    console.warn('Could not read report image manifest:', kind, id, e);
    return null;
  }
}

async function getOrSyncReportImage(kind, id, storagePath, sourceUrl, deterministicPath) {
  const key = imageCacheKey(kind, id);
  let data = await getCachedLocalImageAsync(key);
  if (data) return data;
  if (!FIREBASE_ENABLED || !currentSchoolId) return '';

  const tryDescriptor = async (path, url) => {
    if (!path && !url) return '';
    clearMissingCloudImage(kind, id);
    const result = await syncOneCloudImage(kind, id, path || '', url || '', false);
    if (result && result.ok) return await getCachedLocalImageAsync(key);
    return '';
  };

  if (storagePath || sourceUrl) {
    try {
      data = await tryDescriptor(storagePath, sourceUrl);
      if (data) return data;
    } catch (e) {
      console.warn('Report image metadata lookup failed:', kind, id, e);
    }
  }

  // Manifest lookup is record-ID based. It still finds a student's photo after
  // promotion/class movement even when an older Storage path contains the old class.
  const manifest = await reportImageManifestDescriptor(kind, id);
  if (manifest) {
    try {
      data = await tryDescriptor(manifest.storagePath, manifest.sourceUrl);
      if (data) return data;
    } catch (e) {
      console.warn('Report image manifest lookup failed:', kind, id, e);
    }
  }

  if (deterministicPath) {
    try {
      data = await tryDescriptor(deterministicPath, '');
      if (data) return data;
    } catch (e) {
      console.warn('On-demand report image sync failed:', kind, id, e);
    }
  }
  return '';
}

async function resolveReportStaffForClass(settings, classInfo, fallbackClassId) {
  const staffList = DB.get(KEYS.staff, []);
  const classId = classInfo ? classInfo.id : (fallbackClassId || '');
  let classTeacher = classInfo && classInfo.classTeacherId
    ? staffList.find(s => s.id === classInfo.classTeacherId) : null;
  if (!classTeacher && classId) {
    const cls = DB.get(KEYS.classes, []).find(c => c.id === classId);
    if (cls && cls.classTeacherId) classTeacher = staffList.find(s => s.id === cls.classTeacherId) || null;
  }
  let headTeacher = settings && settings.headTeacherId
    ? staffList.find(s => s.id === settings.headTeacherId) : null;
  if (!headTeacher) {
    headTeacher = staffList.find(s => {
      const role = String(s.role || '').toLowerCase().replace(/\s+/g, '');
      return role === 'headteacher';
    }) || null;
  }
  return { classId, classTeacher, headTeacher };
}

async function optimizeReportImage(dataUrl,options={}){
  if(!isDataImage(dataUrl))return '';
  const context=JSON.stringify([typeof sessionGeneration==='undefined'?null:sessionGeneration,typeof currentUid==='undefined'?null:currentUid,typeof currentSchoolId==='undefined'?null:currentSchoolId]);
  let cache=optimizeReportImage.cache;
  if(!cache||cache.context!==context)optimizeReportImage.cache=cache={context,entries:[],photoHits:0};
  const trim=()=>{while(cache.entries.length>48||cache.entries.reduce((sum,item)=>sum+item.bytes,0)>16000000)cache.entries.shift();};
  const variant=JSON.stringify([options.maxWidth||512,options.maxHeight||512,!!options.photo]);
  const found=cache.entries.find(item=>item.source===dataUrl&&item.variant===variant);
  if(found){cache.entries.splice(cache.entries.indexOf(found),1);cache.entries.push(found);if(options.photo)cache.photoHits++;return found.promise;}
  const entry={source:dataUrl,variant,bytes:dataUrl.length,promise:null};
  entry.promise=encodeReportImage(dataUrl,options).then(encoded=>{entry.bytes+=encoded.length;trim();return encoded;}).catch(error=>{cache.entries=cache.entries.filter(item=>item!==entry);throw error;});
  // Keep recent prepared pupil photos for repeat batches without retaining unbounded originals or encoded images.
  if(dataUrl.length<=8000000){cache.entries.push(entry);trim();}
  return entry.promise;
}

async function encodeReportImage(dataUrl,{maxWidth=512,maxHeight=512,photo=false}={}){
  if(!isDataImage(dataUrl))return '';
  return new Promise((resolve,reject)=>{
    const image=new Image();image.onload=()=>{
      try{
        const width=image.naturalWidth||image.width,height=image.naturalHeight||image.height;
        if(!width||!height)throw Error('Image has no usable dimensions.');
        const scale=Math.min(1,maxWidth/width,maxHeight/height),canvas=document.createElement('canvas');
        canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
        const ctx=canvas.getContext('2d');if(!ctx)throw Error('Could not prepare report image.');
        if(photo){ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);}
        ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='high';ctx.drawImage(image,0,0,canvas.width,canvas.height);
        const data=photo?canvas.toDataURL('image/jpeg',0.85):canvas.toDataURL('image/png');
        if(!isDataImage(data))throw Error('Could not encode report image.');resolve(data);
      }catch(error){reject(error);}
    };image.onerror=()=>reject(Error('Could not decode report image.'));image.src=dataUrl;
  });
}

async function prepareSharedReportAssets(settings,classInfo,fallbackClassId){
  const {classTeacher,headTeacher}=await resolveReportStaffForClass(settings,classInfo,fallbackClassId);
  const safeImage=async(read,options)=>{try{return await optimizeReportImage(await read(),options);}catch(error){console.warn('Report image preparation failed:',error);return '';}};
  const signature=staff=>safeImage(async()=>staff?(isDataImage(staff.signature)?staff.signature:await getOrSyncReportImage('staff',staff.id,staff.signatureStoragePath||'',staff.signatureUrl||'',`schools/${currentSchoolId}/signatures/${staff.id}`)):'',{maxWidth:640,maxHeight:240});
  const classSignature=signature(classTeacher);
  const [logo,classTeacherSignature,headTeacherSignature]=await Promise.all([
    safeImage(async()=>settings?(isDataImage(settings.logo)?settings.logo:await getOrSyncReportImage('logo','school',settings.logoStoragePath||'',settings.logoUrl||'',`schools/${currentSchoolId}/logos/school-logo`)):'',{maxWidth:384,maxHeight:384}),
    classSignature,classTeacher&&headTeacher&&classTeacher.id===headTeacher.id?classSignature:signature(headTeacher)
  ]);
  return {logo,classTeacherSignature,headTeacherSignature,classTeacherName:classTeacher?.name||'',headTeacherName:headTeacher?.name||''};
}

async function prepareReportAssets(result,settings,classInfo,sharedAssets){
  // Resolve the current pupil record, preserving the existing offline image lookup.
  const student=DB.get(KEYS.students,[]).find(s=>s.id===result?.student?.id)||result?.student;
  const photoPromise=(async()=>{try{const source=student?(isDataImage(student.photo)?student.photo:await getOrSyncReportImage('student',student.id,student.photoStoragePath||'',student.photoUrl||'',student.classId?`schools/${currentSchoolId}/student-photos/${student.classId}/${student.id}`:'')):'';return await optimizeReportImage(source,{maxWidth:480,maxHeight:560,photo:true});}catch(error){console.warn('Report photo preparation failed:',error);return '';}})();
  const [shared,photo]=await Promise.all([sharedAssets||prepareSharedReportAssets(settings,classInfo,result?.student?.classId),photoPromise]);
  return {...shared,photo};
}

async function withReportAssetDeadline(promise, label, timeoutMs = 15000) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ ready:false, source:'timeout', message:`${label} check exceeded ${Math.round(timeoutMs/1000)} seconds.` }), timeoutMs);
      })
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

async function checkReportImageAsset(kind, id, inlineValue, storagePath, sourceUrl, deterministicPath, label) {
  if (isDataImage(inlineValue)) return { ready:true, source:'record', message:'Ready in the current record.' };
  const key=imageCacheKey(kind,id);
  const local=await getCachedLocalImageAsync(key);
  if(local) return { ready:true, source:'local-cache', message:'Ready in this device cache.' };
  if(!FIREBASE_ENABLED||!currentSchoolId) return { ready:false, source:'local-only', message:'Not available in this device cache and cloud sync is unavailable.' };
  const failures=[];
  const tryDescriptor=async(sourceLabel,path,url)=>{
    if(!path&&!url)return null;
    clearMissingCloudImage(kind,id);
    const result=await syncOneCloudImage(kind,id,path||'',url||'',false);
    if(result&&result.ok){const cached=await getCachedLocalImageAsync(key);if(cached)return {ready:true,source:sourceLabel,message:`Recovered from ${sourceLabel}.`};}
    if(result&&result.errorMessage)failures.push(`${sourceLabel}: ${result.errorMessage}`);
    return null;
  };
  if(storagePath||sourceUrl){const result=await tryDescriptor('saved image metadata',storagePath,sourceUrl);if(result)return result;}
  const manifest=await reportImageManifestDescriptor(kind,id);
  if(manifest){const result=await tryDescriptor('cloud image manifest',manifest.storagePath,manifest.sourceUrl);if(result)return result;}
  else failures.push('cloud image manifest: no usable entry');
  if(deterministicPath){const result=await tryDescriptor('expected Storage path',deterministicPath,'');if(result)return result;}
  return { ready:false, source:'missing', message:failures.length?failures.join(' | '):`${label||'Asset'} was not found locally or in cloud storage.` };
}

async function mapReportAssetsWithLimit(items,limit,worker){
  const output=new Array(items.length);let nextIndex=0;
  const runners=Array.from({length:Math.max(1,Math.min(limit,items.length||1))},async()=>{while(nextIndex<items.length){const index=nextIndex++;output[index]=await worker(items[index],index);}});
  await Promise.all(runners);return output;
}
function clearReportAssetCheck(){const wrap=document.getElementById('reportAssetCheckWrap');if(!wrap)return;wrap.innerHTML='';wrap.classList.add('hidden');}
function reportAssetStatusHtml(label,result,detail){const ready=!!(result&&result.ready),state=ready?'Ready':'Needs attention',cls=ready?'ready':'warning';return `<div class="report-asset-status-row ${cls}"><div><strong>${escapeHtml(label)}</strong>${detail?`<span>${escapeHtml(detail)}</span>`:''}</div><b>${state}</b></div>`;}

async function runReportAssetCheck(classId){
  const wrap=document.getElementById('reportAssetCheckWrap');if(!wrap)return null;
  if(!classId||!canAccessClass(classId)){wrap.classList.remove('hidden');wrap.innerHTML='<div class="report-asset-check-card warning"><strong>Report Asset Check</strong><p>Select a class you can access first.</p></div>';return null;}
  const settings=DB.get(KEYS.settings,{}),classInfo=DB.get(KEYS.classes,[]).find(c=>c.id===classId)||null;
  const results=computeClassResults(classId,settings.currentTerm,settings.currentYear);
  const reportable=results.filter(r=>Array.isArray(r.entries)&&r.entries.length>0);
  const resolvedStaff=await resolveReportStaffForClass(settings,classInfo,classId);
  const logoCheck=await withReportAssetDeadline(checkReportImageAsset('logo','school',settings.logo||'',settings.logoStoragePath||'',settings.logoUrl||'',currentSchoolId?`schools/${currentSchoolId}/logos/school-logo`:'','School logo'),'School logo');
  const classTeacherCheck=resolvedStaff.classTeacher?await withReportAssetDeadline(checkReportImageAsset('staff',resolvedStaff.classTeacher.id,resolvedStaff.classTeacher.signature||'',resolvedStaff.classTeacher.signatureStoragePath||'',resolvedStaff.classTeacher.signatureUrl||'',currentSchoolId?`schools/${currentSchoolId}/signatures/${resolvedStaff.classTeacher.id}`:'','Class Teacher signature'),'Class Teacher signature'):{ready:false,source:'assignment',message:'Ask the Head Teacher to select a Class Teacher under Classes → Edit. Report signatures use only that designated staff member.'};
  const headTeacherCheck=resolvedStaff.headTeacher?await withReportAssetDeadline(checkReportImageAsset('staff',resolvedStaff.headTeacher.id,resolvedStaff.headTeacher.signature||'',resolvedStaff.headTeacher.signatureStoragePath||'',resolvedStaff.headTeacher.signatureUrl||'',currentSchoolId?`schools/${currentSchoolId}/signatures/${resolvedStaff.headTeacher.id}`:'','Head Teacher signature'),'Head Teacher signature'):{ready:false,source:'assignment',message:'No Head Teacher Staff record could be resolved. Check Setup → Head Teacher and the Staff record.'};
  const studentRecords=DB.get(KEYS.students,[]);
  const photoChecks=await mapReportAssetsWithLimit(reportable,4,async result=>{const currentStudent=studentRecords.find(s=>s.id===result.student.id)||result.student;const check=await withReportAssetDeadline(checkReportImageAsset('student',currentStudent.id,currentStudent.photo||'',currentStudent.photoStoragePath||'',currentStudent.photoUrl||'',currentStudent.classId&&currentSchoolId?`schools/${currentSchoolId}/student-photos/${currentStudent.classId}/${currentStudent.id}`:'',`${currentStudent.name||'Student'} photo`),`${currentStudent.name||'Student'} photo`);return {student:currentStudent,check};});
  const missingPhotos=photoChecks.filter(item=>!item.check.ready),readyPhotos=photoChecks.length-missingPhotos.length;
  const criticalMissing=(!classTeacherCheck.ready?1:0)+(!headTeacherCheck.ready?1:0)+missingPhotos.length;
  let html=`<div class="report-asset-check-card ${criticalMissing?'warning':'ready'}"><div class="report-asset-check-head"><div><strong>Report Asset Check</strong><span>${escapeHtml(classInfo?classInfo.name:'Selected class')} · ${escapeHtml(settings.currentTerm||'')} ${escapeHtml(settings.currentYear||'')}</span></div><b>${criticalMissing?`${criticalMissing} issue${criticalMissing===1?'':'s'}`:'Ready'}</b></div>`;
  html+=reportAssetStatusHtml('School logo',logoCheck,logoCheck.ready?logoCheck.message:`Optional · ${logoCheck.message}`);
  html+=reportAssetStatusHtml('Class Teacher signature',classTeacherCheck,resolvedStaff.classTeacher?`${resolvedStaff.classTeacher.name||'Class Teacher'} · ${classTeacherCheck.message}`:classTeacherCheck.message);
  html+=reportAssetStatusHtml('Head Teacher signature',headTeacherCheck,resolvedStaff.headTeacher?`${resolvedStaff.headTeacher.name||'Head Teacher'} · ${headTeacherCheck.message}`:headTeacherCheck.message);
  html+=`<div class="report-asset-status-row ${missingPhotos.length?'warning':'ready'}"><div><strong>Student photos</strong><span>${readyPhotos}/${photoChecks.length} reportable student photo${photoChecks.length===1?'':'s'} ready</span></div><b>${missingPhotos.length?`${missingPhotos.length} missing`:'Ready'}</b></div>`;
  if(!reportable.length)html+='<p class="hint report-asset-note">No students currently have reportable grades in this class, so no student photos were checked.</p>';
  if(missingPhotos.length){html+=`<details class="report-asset-missing"><summary>Show ${missingPhotos.length} student photo issue${missingPhotos.length===1?'':'s'}</summary><ul>`;missingPhotos.forEach(item=>{html+=`<li><strong>${escapeHtml(item.student.name||item.student.id||'Student')}</strong><span>${escapeHtml(item.check.message||'Photo unavailable.')}</span></li>`;});html+='</ul></details>';}
  html+=`<p class="hint report-asset-note">${criticalMissing?'Resolve the items marked Needs attention before generating official reports. You may still generate a report, but SchoolHub will warn you first.':'All critical photos and signatures needed for the selected class are ready.'}</p></div>`;
  wrap.innerHTML=html;wrap.classList.remove('hidden');return {classId,criticalMissing,logoCheck,classTeacherCheck,headTeacherCheck,photoChecks};
}
function reportAssetIssuesForPrepared(result,assets){const issues=[],studentName=result&&result.student?(result.student.name||result.student.id||'Student'):'Student';if(!assets||!assets.photo)issues.push(`${studentName}: student photo is unavailable`);if(!assets||!assets.classTeacherName)issues.push('Class Teacher: ask the Head Teacher to select a Class Teacher under Classes → Edit');else if(!assets.classTeacherSignature)issues.push(`${assets.classTeacherName}: Class Teacher signature is unavailable`);if(!assets||!assets.headTeacherName)issues.push('Head Teacher: no Staff record could be resolved');else if(!assets.headTeacherSignature)issues.push(`${assets.headTeacherName}: Head Teacher signature is unavailable`);return issues;}
function confirmReportAssetIssues(issues){const unique=Array.from(new Set((issues||[]).filter(Boolean)));if(!unique.length)return true;const shown=unique.slice(0,8),more=unique.length>shown.length?`\n…plus ${unique.length-shown.length} more issue(s).`:'';return confirm(`Report Asset Check found ${unique.length} issue${unique.length===1?'':'s'}:\n\n`+shown.map(item=>`• ${item}`).join('\n')+more+'\n\nGenerate the report anyway? No credits are deducted if you cancel here.');}

async function runReportAction(button, action) {
  const ownsProgress=!runReportAction.button;if(ownsProgress)runReportAction.button=button;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Preparing PDF…';
  try { await action(); }
  catch (error) {
    console.error('Report generation failed:', error);
    alert('Unable to generate the report: ' + (error.message || error) + '. Please try again.');
  } finally {
    button.disabled = false;
    button.textContent = label;
    if(ownsProgress)runReportAction.button=null;
  }
}

function reportPdfConstructor() {
  const Constructor = window.jspdf && window.jspdf.jsPDF;
  if (!Constructor) throw new Error('The PDF library has not loaded. Reconnect to the internet and reload the app');
  return Constructor;
}

function reportUsesCredits(settings) {
  return getReportTheme(settings).id !== 'bw';
}

let preparedReportUrl = null;
function reportPreviewScale(context) {
  if (context.earlyYears) return { title: 'Nursery/KG school scale · A–E', bands: EARLY_YEARS_BANDS, note: 'School-defined numeric scale; not the official NaCCA KG assessment scale.' };
  if (context.classWeight === 30) return { title: 'WAEC-style school scale · 1–9', bands: WAEC_STYLE_BANDS, note: 'School-selected estimate; not official WAEC BECE grade boundaries.' };
  return { title: 'SBA grading · 1–9', bands: GRADE_BANDS.map((b, i) => ({ ...b, max: i ? GRADE_BANDS[i - 1].min - 1 : 100 })), note: 'Remarks: 80–100 Highly Proficient; 54–79 Proficient; 46–53 Approaching Proficiency; 40–45 Developing; 0–39 Emerging.' };
}
function showPreparedReport(url, filename, autoDownload = true, deliveryOptions = null, reportContext = null) {
  document.getElementById('preparedReportDialog')?.remove();
  if (preparedReportUrl) URL.revokeObjectURL(preparedReportUrl);
  preparedReportUrl = url;
  const overlay = document.createElement('div');
  overlay.id = 'preparedReportDialog';
  overlay.className = 'about-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'preparedReportTitle');
  overlay.innerHTML = '<div class="about-box"><h2 id="preparedReportTitle">Report ready</h2><p data-report-note>Your PDF is ready. Save it, or open it to print. These links use the same generated report and do not use additional credits.</p><p class="prepared-report-name"></p><div class="learner-journey" data-report-readiness hidden></div><section class="report-preview-review" data-report-review hidden><h3>Review before publishing or emailing</h3><p><strong>Grade scale:</strong> <span data-report-scale></span></p><p class="hint" data-report-scale-bands></p><p class="hint" data-report-scale-note></p><p><strong>Parent email recipient:</strong> <span data-report-recipient></span></p><div data-report-pdf class="report-pdf-preview" aria-label="Report card PDF image preview"></div><p class="hint">If the image preview cannot load, save the original PDF to inspect it before approval.</p><label class="report-review-check"><input type="checkbox" data-report-reviewed> I have checked the PDF, grade scale and parent recipient.</label></section><p class="hint" data-report-error hidden></p><div class="prepared-report-actions"><button type="button" class="btn-primary" data-report-share hidden>Share PDF</button><button type="button" class="btn-primary" data-report-publish hidden>Publish to Parent Portal</button><button type="button" class="btn-primary" data-report-email hidden>Send report email</button><a class="btn-primary" data-report-download>Save PDF</a><a class="btn-primary" data-report-compose hidden>Open parent draft</a><a class="btn-primary" data-report-open target="_blank" rel="noopener">Open / Print PDF</a><button type="button" class="btn-text" data-report-close data-dismiss-ui>Close</button></div><p class="hint" data-report-email-preview hidden></p><p class="hint" data-report-publish-status role="status" aria-live="polite"></p></div>';
  overlay.querySelector('.prepared-report-name').textContent = filename;
  const download = overlay.querySelector('[data-report-download]');
  const shareButton = overlay.querySelector('[data-report-share]');
  const note = overlay.querySelector('[data-report-note]');
  const errorInfo = overlay.querySelector('[data-report-error]');
  const compose = overlay.querySelector('[data-report-compose]');
  const publishButton = overlay.querySelector('[data-report-publish]');
  const publishStatus = overlay.querySelector('[data-report-publish-status]');
  const emailButton = overlay.querySelector('[data-report-email]');
  const emailPreview = overlay.querySelector('[data-report-email-preview]');
  const reviewCheckbox = overlay.querySelector('[data-report-reviewed]');
  const requiresReportReview = !!(reportContext && currentSchoolId && canPrintClassReports(reportContext.classId));
  download.href = url;
  download.download = filename;
  const openPdf = overlay.querySelector('[data-report-open]');
  openPdf.href = url;
  if (navigator.pdfViewerEnabled === false) {
    openPdf.removeAttribute('target');
    openPdf.download = filename;
    openPdf.textContent = 'Download / Open PDF';
    errorInfo.hidden = false;
    errorInfo.textContent = 'This browser does not have an embedded PDF viewer. Download the original PDF to inspect or print it.';
  }
  let imagePreview = null;
  if (requiresReportReview) {
    const savedRecipient = String(reportContext.parentEmail || '').trim().toLowerCase();
    const review = overlay.querySelector('[data-report-review]');
    const reviewed = reviewCheckbox;
    const scale = reportPreviewScale(reportContext);
    review.hidden = false;
    overlay.querySelector('[data-report-scale]').textContent = scale.title;
    overlay.querySelector('[data-report-scale-bands]').textContent = scale.bands.map(b => `${b.min}–${b.max} ${b.grade}${b.label ? ` ${b.label}` : ''}`).join(' · ');
    overlay.querySelector('[data-report-scale-note]').textContent = scale.note;
    overlay.querySelector('[data-report-recipient]').textContent = savedRecipient || 'Not saved. Add Parent/Guardian Email in Students.';
    const inlinePdf = overlay.querySelector('[data-report-pdf]');
    if (typeof window !== 'undefined' && window.SchoolHubPdfPreview && reportContext.pdfBlob) {
      imagePreview = window.SchoolHubPdfPreview.mount(reportContext.pdfBlob, inlinePdf);
    } else inlinePdf.textContent = 'The image preview is unavailable. Save the original PDF to inspect it.';
    publishButton.disabled = true;
    shareButton.disabled = true;
    reviewed.addEventListener('change', () => { if (publishButton.textContent !== 'Published') publishButton.disabled = !reviewed.checked; emailButton.disabled = !reviewed.checked; shareButton.disabled = !reviewed.checked; });
    const missingSubjects = Array.isArray(reportContext.missingSubjects) ? reportContext.missingSubjects : [];
    const readiness = overlay.querySelector('[data-report-readiness]');
    readiness.hidden = false;
    readiness.innerHTML = `<strong>Check before sending</strong><p>${missingSubjects.length ? `Missing scores: ${escapeHtml(missingSubjects.join(', '))}. The PDF is incomplete.` : 'All selected subject scores are present.'}</p><p>${savedRecipient ? `Saved parent email: ${escapeHtml(savedRecipient)}` : 'Parent email missing. Add it in Students to send directly.'}</p><p>${reportContext.parentPhone ? `Saved parent phone: ${escapeHtml(reportContext.parentPhone)}` : 'Parent phone missing. Add it in Students to share through WhatsApp.'}</p>`;
    const requestedRecipient = deliveryOptions?.channel === 'email' ? String(deliveryOptions.recipient || '').trim().toLowerCase() : savedRecipient;
    const subject = String(deliveryOptions?.subject || `${reportContext.studentName}'s ${reportContext.term} ${reportContext.year} report card`);
    const message = String(deliveryOptions?.channel === 'email' ? deliveryOptions.text :
      `Dear ${reportContext.guardianName || 'Parent/Guardian'},\n\nPlease find ${reportContext.studentName}'s report card attached.\n\n${reportContext.schoolName || 'School'}`);
    let publishedReportId = '';
    let mailStatus = null;
    const updateEmailAction = () => {
      const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(savedRecipient);
      emailButton.hidden = !(publishedReportId && mailStatus?.configured && valid && requestedRecipient === savedRecipient);
      emailButton.disabled = !reviewed.checked;
      emailPreview.hidden = emailButton.hidden;
      if (!emailButton.hidden) emailPreview.textContent = `From ${mailStatus.from} · To ${savedRecipient} · Subject: ${subject}. Review the PDF and message before sending.`;
    };
    firebase.functions().httpsCallable('getSchoolMailStatus')({ expectedSchoolId: currentSchoolId })
      .then(response => { if (overlay.isConnected) { mailStatus = response.data || null; updateEmailAction(); } })
      .catch(() => { if (overlay.isConnected) { mailStatus = null; updateEmailAction(); } });
    publishButton.hidden = false;
    publishButton.addEventListener('click', async () => {
      if (!reviewed.checked) { publishStatus.textContent = 'Review the PDF, grade scale and recipient first.'; return; }
      if (!confirm(`Publish ${reportContext.studentName}'s ${reportContext.term} ${reportContext.year} PDF to linked parents? This replaces any previously published PDF for that term.`)) return;
      publishButton.disabled = true;
      publishButton.textContent = 'Publishing…';
      publishStatus.textContent = 'Uploading the approved report securely…';
      try {
        if (reportContext.schoolId !== currentSchoolId) throw new Error('Your school changed. Generate the report again.');
        const bytes = new Uint8Array(await reportContext.pdfBlob.arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
        const response = await firebase.functions().httpsCallable('publishParentReportCard')({
          expectedSchoolId: currentSchoolId,
          studentId: reportContext.studentId,
          term: reportContext.term,
          year: reportContext.year,
          pdfBase64: btoa(binary)
        });
        if (!response.data?.published) throw new Error('The report was not published. Please try again.');
        publishedReportId = response.data.reportId;
        updateEmailAction();
        publishStatus.textContent = `Published. Linked parents can download this PDF in their Parent Portal after refreshing it.${!mailStatus?.configured ? ` Direct email from ${mailStatus?.schoolEmail || 'this school'} needs a verified outgoing account.` : !savedRecipient ? ' Save the Parent/Guardian Email in Students to send directly.' : requestedRecipient !== savedRecipient ? ' Save the selected email in Students before sending directly.' : ''}`;
        publishButton.textContent = 'Published';
      } catch (error) {
        publishStatus.textContent = error.message || 'Could not publish the PDF. Check your connection and try again.';
        publishButton.disabled = false;
        publishButton.textContent = 'Publish to Parent Portal';
      }
    });
    emailButton.addEventListener('click', async () => {
      if (!reviewed.checked) { publishStatus.textContent = 'Review the PDF, grade scale and recipient first.'; return; }
      if (!publishedReportId || !mailStatus?.configured) return;
      if (!confirm(`Send this published PDF from ${mailStatus.from} to ${savedRecipient}?${missingSubjects.length ? `\n\nWarning: missing scores for ${missingSubjects.join(', ')}. This report is incomplete.` : ''}\n\nSubject: ${subject}\n\n${message}`)) return;
      emailButton.disabled = true;
      emailButton.textContent = 'Sending…';
      publishStatus.textContent = 'Sending the PDF to the saved parent email…';
      try {
        if (reportContext.schoolId !== currentSchoolId) throw new Error('Your school changed. Generate the report again.');
        const result = await firebase.functions().httpsCallable('sendParentReportEmail')({
          expectedSchoolId: currentSchoolId, reportId: publishedReportId,
          requestId: crypto.randomUUID(), recipient: savedRecipient, subject, text: message
        });
        if (!result.data?.accepted) throw new Error('Email delivery was not confirmed.');
        publishStatus.textContent = `Email accepted for ${savedRecipient}. The PDF was attached. The parent can also download it in Parent Portal.`;
        emailButton.textContent = 'Email accepted';
      } catch (error) {
        publishStatus.textContent = error.message || 'Email delivery was not confirmed. Check the sender’s Sent folder before trying again.';
        emailButton.disabled = false;
        emailButton.textContent = 'Send report email';
      }
    });
  }
  const showFallback = error => {
    const channel = deliveryOptions?.channel;
    const recipient = String(deliveryOptions?.recipient || '').trim();
    const subject = String(deliveryOptions?.subject || 'SchoolHub report card');
    const message = String(deliveryOptions?.text || 'Please find the report card attached.');
    if (channel === 'email') {
      compose.href = `mailto:${encodeURIComponent(recipient)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`;
      compose.textContent = 'Open parent email draft';
      compose.hidden = false;
    } else if (channel === 'whatsapp') {
      const phone = guardianWhatsAppDigits(recipient);
      if (phone) {
        compose.href = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
        compose.target = '_blank';
        compose.rel = 'noopener';
        compose.textContent = 'Open parent WhatsApp chat';
        compose.hidden = false;
      }
    }
    note.textContent = 'This device could not attach the PDF directly. Tap Save PDF, open the parent draft, and attach that saved PDF before sending. Nothing has been sent yet.';
    if (error) {
      console.warn('Report file sharing failed:', error);
      errorInfo.textContent = `${error.name || 'Share error'}${error.message ? `: ${String(error.message).slice(0, 180)}` : ''}`;
      errorInfo.hidden = false;
    }
  };
  if (deliveryOptions?.file && deliveryOptions?.shareData) {
    shareButton.hidden = false;
    note.textContent = deliveryOptions.channel === 'email'
      ? `Choose your email app, then address the message to ${deliveryOptions.recipient || 'the parent'} before sending.`
      : 'Choose WhatsApp, then select the parent chat before sending.';
    let fileOnlyRetry = false;
    shareButton.addEventListener('click', async () => {
      if (requiresReportReview && !reviewCheckbox.checked) { errorInfo.textContent = 'Review the PDF, grade scale and recipient first.'; errorInfo.hidden = false; return; }
      shareButton.disabled = true;
      shareButton.textContent = 'Opening share options…';
      try {
        await navigator.share(fileOnlyRetry ? { files: [deliveryOptions.file] } : deliveryOptions.shareData);
        deliveryOptions.onResult?.('shared');
        close();
      } catch (error) {
        if (error?.name === 'AbortError') {
          shareButton.disabled = false;
          shareButton.textContent = fileOnlyRetry ? 'Try PDF only' : 'Share PDF';
          note.textContent = 'Nothing was sent. You can try sharing again or save the PDF.';
          deliveryOptions.onResult?.('cancelled');
          return;
        }
        fileOnlyRetry = true;
        shareButton.disabled = false;
        shareButton.textContent = 'Try PDF only';
        showFallback(error);
        deliveryOptions.onResult?.('fallback');
      }
    });
  } else if (deliveryOptions?.fallback) {
    showFallback(null);
  }
  const previousFocus = document.activeElement;
  const close = () => {
    imagePreview?.destroy();
    overlay.remove();
    if (preparedReportUrl === url) preparedReportUrl = null;
    setTimeout(() => URL.revokeObjectURL(url), 600000);
    previousFocus?.focus();
  };
  overlay.querySelector('[data-report-close]').addEventListener('click', close);
  overlay.addEventListener('keydown', event => {
    if (event.key === 'Escape') close();
    if (event.key === 'Tab') {
      const first = shareButton.hidden ? download : shareButton, last = overlay.querySelector('[data-report-close]');
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  });
  document.body.appendChild(overlay);
  (requiresReportReview ? reviewCheckbox : deliveryOptions?.file ? shareButton : download).focus();
  if (autoDownload) download.click();
}

function reportGenerationProgress(message){
  const button=typeof runReportAction==='function'?runReportAction.button:null;
  if(button&&button.isConnected!==false){button.textContent=message;button.setAttribute?.('aria-live','polite');}
}
function reportGenerationSession(){
  const generation=typeof sessionGeneration==='undefined'?null:sessionGeneration,uid=typeof currentUid==='undefined'?null:currentUid,school=typeof currentSchoolId==='undefined'?null:currentSchoolId;
  return ()=>{if(typeof isCurrentSession==='function'&&!isCurrentSession(generation,uid,school))throw Error('Your school session changed. Generate the report again.');};
}

async function downloadGeneratedReport(doc, filename, count, reportType = 'paid', classId, shareOptions, reportContext = null) {
  if (!enforceGuestTrial()) return 'blocked';
  // Serialize before deducting, then download the same prepared PDF.
  const pdfBlob = doc.output('blob');
  const url = URL.createObjectURL(pdfBlob);
  let offered = false;
  try {
    if (reportType === 'bw-single' && isActiveGuest()) {
      if (bwFreeRemaining() <= 0) {
        alert('Your 10 free guest reports are used. Register your school to continue.');
        return 'blocked';
      }
      localStorage.setItem(GUEST_BW_USAGE_KEY, String(BW_FREE_REPORT_LIMIT - bwFreeRemaining() + 1));
      renderReportCreditStatus();
    } else if (count) {
      try { await consumeReportCredits(count, crypto.randomUUID(), reportType, classId); }
      catch (error) { alert(error.message || 'School credits could not be confirmed. The report was not prepared.'); return 'blocked'; }
    }
    if (shareOptions) {
      try {
        if (typeof File === 'function' && typeof navigator.share === 'function') {
          const file = new File([pdfBlob], filename, { type: 'application/pdf' });
          if (!navigator.canShare || navigator.canShare({ files: [file] })) {
            const shareData = { files: [file], title: shareOptions.subject || 'SchoolHub report card', text: shareOptions.text || '' };
            showPreparedReport(url, filename, false, { file, shareData, channel: shareOptions.channel, recipient: shareOptions.recipient, subject: shareOptions.subject, text: shareOptions.text, onResult: shareOptions.onResult }, reportContext && { ...reportContext, pdfBlob });
            offered = true;
            return 'ready';
          }
        }
      } catch (error) {
        console.warn('File sharing is unavailable; offering the PDF download instead:', error);
      }
      showPreparedReport(url, filename, false, { fallback: true, channel: shareOptions.channel, recipient: shareOptions.recipient, subject: shareOptions.subject, text: shareOptions.text }, reportContext && { ...reportContext, pdfBlob });
      offered = true;
      return 'fallback';
    }
    showPreparedReport(url, filename, true, null, reportContext && { ...reportContext, pdfBlob });
    offered = true;
    return 'downloaded';
  } finally {
    if (!offered) URL.revokeObjectURL(url);
  }
}
let reportGenerationBusy = false;
async function generateSinglePDF(result, positions, numOnRoll, classInfo, studentRemarks, settingsOverride, shareOptions) {
  if (!enforceGuestTrial() || reportGenerationBusy) return;
  const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
  reportGenerationBusy = true;
  try {
  if (!await requireParentReportAccess(classInfo?.id||result.student.classId)) return;
  const settings = settingsOverride || DB.get(KEYS.settings, {});
  const reportClassId = classInfo?.id || result.student.classId;
  const classGrades = DB.get(KEYS.grades, {})[gradeKey(reportClassId, settings.currentTerm, settings.currentYear)] || {};
  const readiness = reportReadinessFor(result, reportSubjectsForClass(reportClassId, settings.currentTerm, settings.currentYear), classGrades[result.student.id], settings.reportLayout === 'simple');
  if (readiness.status === 'no-scores') { alert('This learner has no Class/SBA or Exam scores in the selected subjects. Enter a score before generating a report.'); return; }
  if(!confirmParentReportCompleteness([result], reportSubjectsForClass(reportClassId, settings.currentTerm, settings.currentYear), classGrades, settings.reportLayout === 'simple'))return;
  if(!window.jspdf?.jsPDF)await window.SchoolHubLibraries.loadJspdf();
  if(!isCurrentSession(token,uid,school))throw new Error('School session changed during report preparation.');
  const Pdf = reportPdfConstructor();
  const doc = new Pdf({compress:true});
  if (reportUsesCredits(settings) && !await ensureCreditsAvailable(1, 'generating a premium report card')) return;
  const valid=reportGenerationSession();
  reportGenerationProgress('Preparing PDF…');
  const [reportFees,assets]=await Promise.all([
    loadReportFeeBalances(classInfo?.id||result.student.classId,settings),
    prepareReportAssets(result,settings,classInfo).catch(error=>{console.warn('Report image preparation failed:',error);return {};})
  ]);
  valid();studentRemarks = reportFeeRemarks(studentRemarks,result.student.id,reportFees);
  const assetIssues = typeof reportAssetIssuesForPrepared === 'function' ? reportAssetIssuesForPrepared(result, assets) : [];
  if (typeof confirmReportAssetIssues === 'function' && !confirmReportAssetIssues(assetIssues)) return;
  drawReportPage(doc, result, settings, positions, numOnRoll, classInfo, studentRemarks, assets);
  const reportStudent = typeof reportShareStudent === 'function' ? reportShareStudent(result) : result.student;
  return await downloadGeneratedReport(doc, `${result.student.name.replace(/\s+/g, '_')}_report.pdf`, 1, reportUsesCredits(settings) ? 'paid' : 'bw-single', classInfo?.id||result.student.classId, shareOptions,
    { schoolId: typeof currentSchoolId === 'undefined' ? '' : currentSchoolId, studentId: result.student.id, studentName: result.student.name, classId: classInfo?.id || result.student.classId,
      term: settings.currentTerm, year: settings.currentYear, parentEmail: reportStudent.parentEmail || '', parentPhone: reportStudent.parentPhone || '',
      missingSubjects: reportReadinessFor(result, reportSubjectsForClass(reportClassId, settings.currentTerm, settings.currentYear), classGrades[result.student.id], settings.reportLayout === 'simple').missing,
      guardianName: reportStudent.guardianName || '', schoolName: settings.schoolName || 'School',
      earlyYears: !!result.earlyYears, classWeight: gradingWeights(settings, settings.currentTerm, settings.currentYear).class });
  } finally { reportGenerationBusy = false; }
}

async function generateCommunicationReport(studentId, shareOptions) {
  const settings = DB.get(KEYS.settings, {});
  const student = DB.get(KEYS.students, []).find(item => String(item.id) === String(studentId));
  if (!student) { alert('Choose a learner before preparing a report card.'); return 'blocked'; }
  const classId = student.classId;
  const classInfo = DB.get(KEYS.classes, []).find(item => String(item.id) === String(classId));
  if (!classInfo) { alert('This learner is not assigned to an active class. Check the student record first.'); return 'blocked'; }
  const results = computeClassResults(classId, settings.currentTerm, settings.currentYear);
  const result = results.find(item => String(item.student.id) === String(student.id));
  if (!result) { alert('There are no report results for this learner in the selected term.'); return 'blocked'; }
  const positions = computeSubjectPositions(classId, settings.currentTerm, settings.currentYear);
  const numOnRoll = studentsForClassYear(classId, settings.currentYear).length;
  const remarksAll = DB.get(KEYS.remarks, {})[gradeKey(classId, settings.currentTerm, settings.currentYear)] || {};
  return generateSinglePDF(result, positions, numOnRoll, classInfo, remarksAll[student.id] || {}, settings, shareOptions);
}
window.generateCommunicationReport = generateCommunicationReport;

function reportBatchClock(){return typeof performance!=='undefined'&&typeof performance.now==='function'?performance.now():Date.now();}
function reportBatchSeconds(milliseconds){return (Math.max(0,milliseconds)/1000).toFixed(1)+'s';}
function reportBatchTimingStatus(message){
  const id=typeof runReportAction==='function'&&runReportAction.button?.id==='historyGenerateAllBtn'?'historyReportBatchTiming':'reportBatchTiming';
  const status=document.getElementById?.(id);
  if(status)status.textContent=message;
}
async function generateBatchPDF(results, positions, numOnRoll, classInfo, remarksAll, settingsOverride) {
  if (!enforceGuestTrial() || reportGenerationBusy) return;
  reportGenerationBusy = true;
  try {
  reportBatchTimingStatus('Checking batch readiness…');
  if (!await requireParentReportAccess(classInfo?.id||results[0]?.student.classId)) {reportBatchTimingStatus('Batch stopped: report access is unavailable.');return;}
  const settings = settingsOverride || DB.get(KEYS.settings, {});
  const reportClassId = classInfo?.id || results[0]?.student.classId;
  const classGrades = DB.get(KEYS.grades, {})[gradeKey(reportClassId, settings.currentTerm, settings.currentYear)] || {};
  const reportSubjects = reportSubjectsForClass(reportClassId, settings.currentTerm, settings.currentYear);
  const groups = results.map(result => ({result, readiness:reportReadinessFor(result, reportSubjects, classGrades[result.student.id], settings.reportLayout === 'simple')}));
  const blocked = groups.filter(item => item.readiness.status === 'no-scores');
  const usable = groups.filter(item => item.readiness.status !== 'no-scores').map(item => item.result);
  if (blocked.length) {
    const names = blocked.slice(0, 12).map(item => item.result.student.name).join(', ');
    alert(`${blocked.length} learner(s) have no Class/SBA or Exam scores and will be excluded from this batch: ${names}${blocked.length > 12 ? ', and others' : ''}. Enter scores to include them.`);
  }
  if (!usable.length) { reportBatchTimingStatus('Batch stopped: every learner is blocked because no scores were entered.'); return; }
  if(!confirmParentReportCompleteness(usable, reportSubjects, classGrades, settings.reportLayout === 'simple')){reportBatchTimingStatus('Batch cancelled during report review.');return;}

  // Batch report generation is always a paid feature. This applies to every
  // report theme, including the free Black & White theme. A class batch may
  // contain many report cards, so the school must have enough credits for
  // every report that will be generated.
  if (!await ensureCreditsAvailable(usable.length, 'generating the class report batch')) {reportBatchTimingStatus('Batch stopped: credits are unavailable.');return;}

  const valid=reportGenerationSession();
  const started=reportBatchClock();
  reportGenerationProgress('Preparing shared images and balances…');
  reportBatchTimingStatus(`Preparing ${usable.length} reports · shared data and images…`);
  const [reportFees,sharedAssets]=await Promise.all([
    loadReportFeeBalances(classInfo?.id||usable[0].student.classId,settings),
    prepareSharedReportAssets(settings,classInfo,usable[0].student.classId).catch(error=>{console.warn('Shared report images unavailable:',error);return {};})
  ]);
  valid();
  const sharedMs=reportBatchClock()-started;
  remarksAll = Object.fromEntries(usable.map(r=>[r.student.id,reportFeeRemarks(remarksAll[r.student.id]||{},r.student.id,reportFees)]));
  const photoStart=reportBatchClock(),photoHitsBefore=typeof optimizeReportImage==='function'?(optimizeReportImage.cache?.photoHits||0):0;
  reportBatchTimingStatus(`Shared data ${reportBatchSeconds(sharedMs)} · preparing pupil photos…`);
  const assetIssues = [];let completed=0;
  const prepared=await mapReportAssetsWithLimit(usable,3,async r=>{
    valid();let assets;
    try{assets=await prepareReportAssets(r,settings,classInfo,sharedAssets);}catch(error){console.warn('Report image preparation failed:',error);assets={};}
    valid();completed++;reportGenerationProgress(`Preparing report ${completed} of ${usable.length}…`);
    if(typeof reportAssetIssuesForPrepared==='function')assetIssues.push(...reportAssetIssuesForPrepared(r,assets));
    return {result:r,assets};
  });
  const photoMs=reportBatchClock()-photoStart,photoHits=Math.max(0,(typeof optimizeReportImage==='function'?(optimizeReportImage.cache?.photoHits||0):0)-photoHitsBefore);
  if (typeof confirmReportAssetIssues === 'function' && !confirmReportAssetIssues(assetIssues)) {reportBatchTimingStatus('Batch cancelled after checking report images.');return;}
  if(!window.jspdf?.jsPDF)await window.SchoolHubLibraries.loadJspdf();
  valid();
  const Pdf = reportPdfConstructor();
  const doc = new Pdf({compress:true});
  const pageStart=reportBatchClock();
  reportBatchTimingStatus(`Shared data ${reportBatchSeconds(sharedMs)} · photos ${reportBatchSeconds(photoMs)} · rendering pages…`);
  for(let index=0;index<prepared.length;index++){
    valid();const item=prepared[index];if(index>0)doc.addPage();
    reportGenerationProgress(`Rendering report ${index+1} of ${prepared.length}…`);
    drawReportPage(doc,item.result,settings,positions,numOnRoll,classInfo,remarksAll[item.result.student.id]||{},item.assets);
    if(index%3===0)await new Promise(resolve=>setTimeout(resolve,0));
  }
  const pageMs=reportBatchClock()-pageStart;
  valid();reportGenerationProgress('Finalizing PDF…');
  reportBatchTimingStatus(`Shared data ${reportBatchSeconds(sharedMs)} · photos ${reportBatchSeconds(photoMs)} · pages ${reportBatchSeconds(pageMs)} · finalizing PDF…`);
  const classFilename = String(classInfo?.name || 'class').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, '_').replace(/[. ]+$/g, '').slice(0,120) || 'class';
  const finalStart=reportBatchClock();
  const outcome=await downloadGeneratedReport(doc, `${classFilename}_report_cards.pdf`, usable.length, 'paid', classInfo?.id||usable[0].student.classId);
  if(outcome==='blocked'){reportBatchTimingStatus('Batch stopped before download. No report PDF was delivered.');return;}
  const finalMs=reportBatchClock()-finalStart;
  reportBatchTimingStatus(`${usable.length} reports ready in ${reportBatchSeconds(reportBatchClock()-started)} · shared data ${reportBatchSeconds(sharedMs)} · photos ${reportBatchSeconds(photoMs)} (${photoHits} reused) · pages ${reportBatchSeconds(pageMs)} · PDF and credit confirmation ${reportBatchSeconds(finalMs)}.`);
  } catch(error) {reportBatchTimingStatus('Batch stopped: '+(error.message||error));throw error;}
  finally { reportGenerationBusy = false; }
}

/* ---------- utils ---------- */
function guardianWhatsAppDigits(value) {
  const compact = String(value ?? '').trim().replace(/[\s().-]/g, '');
  if (/^0[1-9]\d{8}$/.test(compact)) return '233' + compact.slice(1);
  const digits = compact.replace(/^(?:\+|00)/, '');
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : '';
}

function guardianPhoneInAddress(phone, address) {
  if (String(phone ?? '').trim()) return false;
  return /^233[25]\d{8}$/.test(guardianWhatsAppDigits(address));
}

function guardianPhoneHelp(student) {
  if (guardianPhoneInAddress(student.parentPhone, student.houseGps)) {
    return 'A number is saved under House No. / GhanaPost GPS. If it belongs to the parent, open Students → Edit, choose Move to Parent/Guardian phone, then Update.';
  }
  return 'Open Students → Edit, enter a valid Parent/Guardian phone number, then choose Update.';
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

/* ---------- Accounts (Firebase Auth) — optional, off until firebase-config.js has real values ---------- */
const FIREBASE_ENABLED = !!(window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.apiKey && window.FIREBASE_CONFIG.apiKey !== 'YOUR_API_KEY');
const GUEST_MODE_KEY = 'arc_guest_mode';
const GUEST_TRIAL_KEY = 'arc_guest_trial_started';
const GUEST_TRIAL_DURATION = 7 * 24 * 60 * 60 * 1000;

function guestTrialRemaining(now = Date.now()) {
  const raw = localStorage.getItem(GUEST_TRIAL_KEY);
  if (raw === null) return GUEST_TRIAL_DURATION;
  const started = Number(raw);
  if (!Number.isFinite(started) || started <= 0 || started > now) return 0;
  return Math.max(0, started + GUEST_TRIAL_DURATION - now);
}

function isActiveGuest() {
  return !currentUid && !currentSchoolId && sessionReady
    && localStorage.getItem(GUEST_MODE_KEY) === '1' && guestTrialRemaining() > 0;
}

function updateGuestTrialUI() {
  const remaining = guestTrialRemaining();
  const button = document.getElementById('authGuestBtn');
  button.disabled = remaining <= 0;
  button.textContent = remaining <= 0 ? 'Guest trial ended — register your school'
    : localStorage.getItem(GUEST_TRIAL_KEY) === null ? 'Start 7-day guest trial'
    : `Continue guest trial (${Math.ceil(remaining / 86400000)} days left)`;
  document.getElementById('guestTrialNotice').textContent = remaining <= 0
    ? 'Your guest trial has ended. Create an account and register your school to continue. Your guest data is still saved on this device.'
    : 'Try SchoolHub for 7 days, then create an account and register your school. Guest data is saved on this device only.';
}

function enforceGuestTrial() {
  if (currentUid || currentSchoolId || localStorage.getItem(GUEST_MODE_KEY) !== '1') return true;
  // Existing guests receive their first seven-day window when opening this update.
  if (localStorage.getItem(GUEST_TRIAL_KEY) === null) localStorage.setItem(GUEST_TRIAL_KEY, String(Date.now()));
  if (guestTrialRemaining() > 0) return true;
  sessionReady = false;
  sessionDataReady = false;
  hideSyncingMessage();
  showAuthGate();
  updateGuestTrialUI();
  return false;
}

// Check open tabs as well as reloads; block an expired interaction before its handler runs.
setInterval(enforceGuestTrial, 1000);
window.addEventListener('focus', enforceGuestTrial);
document.addEventListener('visibilitychange', enforceGuestTrial);
['click', 'change', 'submit', 'keydown'].forEach(type => document.addEventListener(type, event => {
  if (!enforceGuestTrial() && !event.target.closest('#authGate, #lockScreen')) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true));
let authMode = 'login'; // 'login' or 'signup', toggled in the gate

function hasExistingLocalData() {
  const candidates = ['arc_classes'];
  if (currentUid) candidates.push(`arc_classes__${currentUid}`);
  return candidates.some(k => {
    try { const v = JSON.parse(localStorage.getItem(k)); return Array.isArray(v) && v.length > 0; } catch (e) { return false; }
  });
}

// One-time copy of this device's pre-schools local data into a
// brand-new school at the moment it's registered — so a Head Teacher
// who already used the app solo doesn't see everything appear empty.
// Never runs for "Join a school" — that would mean injecting one
// device's old data into someone else's school.
function migrateDataIntoSchool(schoolId) {
  const legacyKeys = ['arc_settings', 'arc_classes', 'arc_subjects', 'arc_students', 'arc_grades', 'arc_attendance', 'arc_teacher_attendance', 'arc_school_calendar', 'arc_remarks', 'arc_staff'];
  legacyKeys.forEach(base => {
    const schoolKey = `${base}__${schoolId}`;
    if (localStorage.getItem(schoolKey) !== null) return;
    const uidKey = currentUid ? `${base}__${currentUid}` : null;
    const source = (uidKey && localStorage.getItem(uidKey) !== null) ? uidKey : (localStorage.getItem(base) !== null ? base : null);
    if (source) localStorage.setItem(schoolKey, localStorage.getItem(source));
  });
}

/* ---------- Cloud Sync (Firestore) ----------
   Phase 3 uses school-scoped subcollections instead of one large shared
   school document. Teachers only download and write documents for their
   assigned classes/subjects. Head Teachers can synchronize the whole school.
*/
const LAST_SYNCED_KEY = 'arc_last_synced';
const CLOUD_SCHEMA_VERSION = 4;

function schoolRef() {
  return firebase.firestore().collection('schools').doc(currentSchoolId);
}

function classRef(id) {
  return schoolRef().collection('classes').doc(id);
}

function studentRef(id) {
  return schoolRef().collection('students').doc(id);
}

function subjectRef(id) {
  return schoolRef().collection('subjects').doc(id);
}

// Firestore document IDs cannot contain path separators.
// Local SchoolHub keys may contain '/' in academic years such as 2025/2026.
// Encode the complete local key for Firestore, then decode it when reading back.
function cloudKey(key) {
  return encodeURIComponent(String(key));
}

function localKeyFromCloudId(id) {
  try {
    return decodeURIComponent(String(id));
  } catch (e) {
    return String(id);
  }
}

function gradeRef(key) {
  return schoolRef().collection('grades').doc(cloudKey(key));
}

function remarkRef(key) {
  return schoolRef().collection('remarks').doc(cloudKey(key));
}
function attendanceRef(key) {
  return schoolRef().collection('attendance').doc(cloudKey(key));
}
function teacherAttendanceRef(key) {
  return schoolRef().collection('teacherAttendance').doc(cloudKey(key));
}
function schoolCalendarRef(key) {
  return schoolRef().collection('schoolCalendar').doc(cloudKey(key));
}

function saveCalendarChange(key, value, previousKey) {
  const records = DB.get(KEYS.schoolCalendar, {});
  const data = {key,base:Object.hasOwn(records,key)?records[key]:null,value,expectedSchoolId:currentSchoolId};
  if (previousKey !== undefined) {
    data.previousKey=previousKey;
    data.previousBase=Object.hasOwn(records,previousKey)?records[previousKey]:null;
  }
  return safetyCall('changeSchoolCalendar',data);
}

function staffRef(id) {
  return schoolRef().collection('staff').doc(id);
}

// v32: Firestore is the authoritative image manifest. Firebase Storage holds
// the binary, while this collection tells every browser exactly which image
// belongs to which school record. This avoids relying on Storage folder listing.
function imageAssetDocId(kind, id) {
  return encodeURIComponent(`${kind}__${id}`);
}

function imageAssetRef(kind, id) {
  return schoolRef().collection('imageAssets').doc(imageAssetDocId(kind, id));
}

function upsertImageManifest(kind, id, data) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !kind || !id) return Promise.resolve();
  const payload = Object.assign({
    kind: String(kind),
    recordId: String(id),
    schoolId: String(currentSchoolId),
    updatedAt: firebase.firestore.FieldValue.serverTimestamp()
  }, data || {});
  return imageAssetRef(kind, id).set(payload, { merge: true });
}

async function saveCloudImageReference(kind,id,storagePath,base){
  let expected=base;
  if(!expected){
    const ref=kind==='logo'?schoolRef():kind==='staff'?staffRef(id):studentRef(id);
    const snap=await ref.get({source:'server'});
    if(!snap.exists)throw new Error('The image owner record is no longer saved in this school.');
    const record=kind==='logo'?(snap.data()?.profile||{}):(snap.data()||{});
    const prefix=kind==='logo'?'logo':kind==='staff'?'signature':'photo';
    expected={storagePath:String(record[prefix+'StoragePath']||''),sourceUrl:String(record[prefix+'Url']||'')};
  }
  return safetyCall('updateSchoolImageReference',{kind,id,storagePath,base:expected,expectedSchoolId:currentSchoolId});
}

function removeImageManifest(kind, id) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !kind || !id) return Promise.resolve();
  return imageAssetRef(kind, id).delete().catch(() => {});
}


/* ---------- Firebase Storage ---------- */
function storageRef(path) {
  return firebase.storage().ref().child(path);
}

function schoolAssetPath(file, kind, id) {
  // v21: one deterministic Storage object per asset. Re-uploading the same
  // student's photo, staff signature, or school logo replaces the old object
  // instead of creating another file with a different name.
  if (!currentSchoolId) return '';
  if (kind === 'student-photos' && id && String(id).indexOf('/') !== -1) {
    const parts = String(id).split('/');
    return `schools/${currentSchoolId}/student-photos/${parts[0]}/${parts[1]}`;
  }
  return `schools/${currentSchoolId}/${kind}/${id || uid()}`;
}

function fileToDataUrl(file) {
  if (!file) return Promise.resolve('');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read image file.'));
    reader.readAsDataURL(file);
  });
}

// v23 local image architecture:
// localStorage contains structured application data only.
// IndexedDB contains image data. Firebase Storage remains the cloud backup.
const IMAGE_DB_NAME = 'AlatiphA-SchoolHub-Images';
const IMAGE_DB_VERSION = 3;
const IMAGE_DB_STORE = 'images';
let imageDbPromise = null;
const imageMemoryCache = new Map();

// Missing cloud images are optional. Remember Storage 404s for this session so
// stale Firestore photo metadata cannot trigger the same failed request over
// and over while the rest of SchoolHub is synchronizing.
const missingCloudImageCache = new Map();
const MISSING_CLOUD_IMAGE_TTL_MS = 30 * 60 * 1000;

function missingCloudImageKey(kind, id) {
  return `${currentSchoolId || 'local'}__${kind || 'image'}__${id || 'default'}`;
}

function isMissingStorageObjectError(error) {
  if (!error) return false;
  const code = String(error.code || '').toLowerCase();
  const message = String(error.message || error || '').toLowerCase();
  return code === 'storage/object-not-found' ||
    code === 'object-not-found' ||
    /(^|\D)404(\D|$)/.test(message) ||
    message.includes('object does not exist') ||
    message.includes('object-not-found');
}

function rememberMissingCloudImage(kind, id) {
  missingCloudImageCache.set(missingCloudImageKey(kind, id), Date.now() + MISSING_CLOUD_IMAGE_TTL_MS);
}

function isKnownMissingCloudImage(kind, id) {
  const key = missingCloudImageKey(kind, id);
  const until = Number(missingCloudImageCache.get(key) || 0);
  if (!until) return false;
  if (Date.now() >= until) {
    missingCloudImageCache.delete(key);
    return false;
  }
  return true;
}

function clearMissingCloudImage(kind, id) {
  missingCloudImageCache.delete(missingCloudImageKey(kind, id));
}

function stripImagesForLocalStorage(key, value) {
  if (key === KEYS.settings && value && typeof value === 'object') {
    const c = Object.assign({}, value);
    delete c.logo;
    return c;
  }
  if (key === KEYS.students && Array.isArray(value)) {
    return value.map(s => { const c = Object.assign({}, s); delete c.photo; return c; });
  }
  if (key === KEYS.staff && Array.isArray(value)) {
    return value.map(s => { const c = Object.assign({}, s); delete c.signature; return c; });
  }
  return value;
}

function restoreLocalImagesForDbKey(key, value) {
  if (key === KEYS.settings && value && typeof value === 'object') {
    const logo = imageMemoryCache.get(imageCacheKey('logo', 'school')) || '';
    return logo ? Object.assign({}, value, { logo }) : value;
  }
  if (key === KEYS.students && Array.isArray(value)) {
    return value.map(s => {
      const photo = imageMemoryCache.get(imageCacheKey('student', s.id)) || '';
      return photo ? Object.assign({}, s, { photo }) : s;
    });
  }
  if (key === KEYS.staff && Array.isArray(value)) {
    return value.map(s => {
      const signature = imageMemoryCache.get(imageCacheKey('staff', s.id)) || '';
      return signature ? Object.assign({}, s, { signature }) : s;
    });
  }
  return value;
}

function openImageDB() {
  if (imageDbPromise) return imageDbPromise;
  imageDbPromise = new Promise(resolve => {
    try {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(IMAGE_DB_NAME, IMAGE_DB_VERSION);
      req.onupgradeneeded = () => {
        try {
          if (!req.result.objectStoreNames.contains(IMAGE_DB_STORE)) req.result.createObjectStore(IMAGE_DB_STORE);
        } catch (e) {}
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  });
  return imageDbPromise;
}

function cacheLocalImage(cacheKey, dataUrl) {
  return cacheLocalImageWithMeta(cacheKey, dataUrl, null);
}

function getCachedLocalImage(cacheKey) {
  return cacheKey ? (imageMemoryCache.get(cacheKey) || '') : '';
}

function getCachedLocalImageAsync(cacheKey) {
  const fast = getCachedLocalImage(cacheKey);
  if (fast) return Promise.resolve(fast);
  return openImageDB().then(db => new Promise(resolve => {
    if (!db) return resolve('');
    try {
      const tx = db.transaction(IMAGE_DB_STORE, 'readonly');
      const req = tx.objectStore(IMAGE_DB_STORE).get(cacheKey);
      req.onsuccess = () => {
        const raw = req.result;
        const value = raw && typeof raw === 'object' && raw.dataUrl ? String(raw.dataUrl) : String(raw || '');
        if (value) imageMemoryCache.set(cacheKey, value);
        resolve(value);
      };
      req.onerror = () => resolve('');
    } catch (e) { resolve(''); }
  }));
}

function getImageCacheCount() {
  return openImageDB().then(db => new Promise(resolve => {
    if (!db) return resolve(null);
    try {
      const tx = db.transaction(IMAGE_DB_STORE, 'readonly');
      const req = tx.objectStore(IMAGE_DB_STORE).count();
      req.onsuccess = () => resolve(Number(req.result || 0));
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  })).catch(() => null);
}

function removeCachedLocalImage(cacheKey) {
  if (!cacheKey) return;
  imageMemoryCache.delete(cacheKey);
  openImageDB().then(db => {
    if (!db) return;
    try { db.transaction(IMAGE_DB_STORE, 'readwrite').objectStore(IMAGE_DB_STORE).delete(cacheKey); } catch (e) {}
  });
}

async function migrateLegacyImageLocalStorage() {
  const legacy = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.indexOf('schoolhub_image__') === 0) legacy.push(key);
    }
  } catch (e) {}
  for (const fullKey of legacy) {
    try {
      const cacheKey = fullKey.substring('schoolhub_image__'.length);
      const value = localStorage.getItem(fullKey) || '';
      if (cacheKey && isDataImage(value)) await cacheLocalImage(cacheKey, value);
      localStorage.removeItem(fullKey);
    } catch (e) { console.warn('Could not migrate legacy image cache:', fullKey, e); }
  }
}

async function migrateInlineImagesFromLocalRecords() {
  // v21/v22 could still have Base64 images embedded in the structured records.
  // Move those images into IndexedDB before replacing the records with the
  // small metadata-only versions. This is especially important for Chrome
  // installations that have already hit localStorage quota.
  const records = [
    { key: KEYS.settings, kind: 'logo', id: 'school', field: 'logo' },
    { key: KEYS.students, kind: 'student', idField: 'id', field: 'photo' },
    { key: KEYS.staff, kind: 'staff', idField: 'id', field: 'signature' }
  ];

  for (const item of records) {
    let parsed;
    try {
      const raw = localStorage.getItem(item.key);
      if (!raw) continue;
      parsed = JSON.parse(raw);
    } catch (e) {
      continue;
    }

    let changed = false;
    if (item.kind === 'logo') {
      if (parsed && isDataImage(parsed[item.field])) {
        await cacheLocalImage(imageCacheKey('logo', 'school'), parsed[item.field]);
        changed = true;
      }
    } else if (Array.isArray(parsed)) {
      for (const record of parsed) {
        const image = record && record[item.field];
        const id = record && record[item.idField];
        if (id && isDataImage(image)) {
          await cacheLocalImage(imageCacheKey(item.kind, id), image);
          changed = true;
        }
      }
    }

    if (changed) {
      const clean = stripImagesForLocalStorage(item.key, parsed);
      const payload = JSON.stringify(clean);
      try {
        localStorage.removeItem(item.key);
        localStorage.setItem(item.key, payload);
      } catch (e) {
        console.warn('Could not compact legacy image-bearing record:', item.key, e);
      }
    }
  }
}

function isDataImage(value) {
  return /^data:image\//i.test(String(value || ''));
}

function imageCacheKey(kind, id) {
  return `${currentSchoolId || 'local'}__${kind}__${id || 'default'}`;
}

async function hydrateImageCacheFromStorage(kind, id, storagePath, url) {
  const key = imageCacheKey(kind, id);
  const existing = await getCachedLocalImageAsync(key);
  if (existing) return existing;
  const source = storagePath || url || '';
  if (!source || !FIREBASE_ENABLED || !firebase.storage) return '';
  try {
    const data = await reportImageToDataUrl(source);
    if (data) {
      await cacheLocalImage(key, data);
      return data;
    }
  } catch (e) {
    console.warn('Could not hydrate local image cache:', kind, id, e);
  }
  return '';
}

async function hydrateLocalImageCaches(profile, students, staff) {
  // v27 compatibility shim. Images belong in IndexedDB only. Do not copy
  // Base64/data URLs back into localStorage records. Cloud synchronization
  // is handled by syncImagesFromCloud(), and reports read IndexedDB directly.
  return;
}


const LAST_IMAGE_SYNC_KEY = 'arc_last_image_sync';

function imageMetaKey(kind, id) {
  return imageCacheKey(kind, id) + '__meta';
}

function cacheLocalImageWithMeta(cacheKey, dataUrl, meta) {
  if (!cacheKey || !dataUrl) return Promise.resolve('');
  const value = String(dataUrl);
  imageMemoryCache.set(cacheKey, value);
  return openImageDB().then(db => {
    if (!db) return value;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IMAGE_DB_STORE, 'readwrite');
        tx.objectStore(IMAGE_DB_STORE).put({
          dataUrl: value,
          storagePath: meta && meta.storagePath ? String(meta.storagePath) : '',
          sourceUrl: '',
          updatedAt: meta && meta.updatedAt ? String(meta.updatedAt) : '',
          cachedAt: Date.now()
        }, cacheKey);
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => { console.warn('Could not cache image metadata:', cacheKey, tx.error); resolve(value); };
        tx.onabort = () => resolve(value);
      } catch (e) { console.warn('Could not cache image metadata:', cacheKey, e); resolve(value); }
    });
  });
}

function getCachedImageRecordAsync(cacheKey) {
  return openImageDB().then(db => new Promise(resolve => {
    if (!db) return resolve(null);
    try {
      const tx = db.transaction(IMAGE_DB_STORE, 'readonly');
      const req = tx.objectStore(IMAGE_DB_STORE).get(cacheKey);
      req.onsuccess = () => {
        const v = req.result;
        if (!v) return resolve(null);
        if (typeof v === 'string') return resolve({ dataUrl: v, storagePath: '', sourceUrl: '', updatedAt: '', cachedAt: 0 });
        resolve(v && typeof v === 'object' ? v : null);
      };
      req.onerror = () => resolve(null);
    } catch (e) { resolve(null); }
  }));
}

async function cloudImageDescriptor(kind, id, storagePath, sourceUrl) {
  if (!storagePath && !sourceUrl) return null;
  let updatedAt = '';
  try {
    const ref = SchoolHubPrivateImages.reference({storage:firebase.storage(),schoolId:currentSchoolId,storagePath:storagePath||'',legacyUrl:sourceUrl||''});
    const meta = await ref.getMetadata();
    updatedAt = meta && meta.updated ? String(meta.updated) : '';
    clearMissingCloudImage(kind, id);
    return { storagePath: storagePath || (meta && meta.fullPath ? meta.fullPath : ''), sourceUrl: sourceUrl || '', updatedAt, missing: false };
  } catch (e) {
    if (e.code === 'storage/unauthorized' || e.code === 'storage/unauthenticated') throw e;
    const missing = isMissingStorageObjectError(e);
    if (missing) rememberMissingCloudImage(kind, id);
    return { storagePath: storagePath || '', sourceUrl: sourceUrl || '', updatedAt: '', missing };
  }
}

async function blobToDataUrlForSync(blob) {
  if (!blob) throw new Error('Storage returned an empty response.');
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not convert downloaded image.'));
    reader.readAsDataURL(blob);
  });
}

async function downloadCloudImageDataUrl(descriptor) {
 const generation=sessionGeneration,uid=currentUid,school=currentSchoolId;
 const blob=await SchoolHubPrivateImages.read({storage:firebase.storage(),auth:firebase.auth(),schoolId:school,uid,storagePath:descriptor?.storagePath||'',legacyUrl:descriptor?.sourceUrl||'',isCurrent:()=>isCurrentSession(generation,uid,school)});
 const raw=await blobToDataUrlForSync(blob),data=await normalizeReportImage(raw);
 if(!isCurrentSession(generation,uid,school))throw new Error('The image session changed.');
 if(!data)throw new Error('Browser could not decode the private image.');
 return {data,method:'authenticated-storage',attempts:[]};
}

function formatImageSyncError(error) {
  if (!error) return 'Unknown error';
  const code = error.code ? String(error.code) : '';
  const message = error.message ? String(error.message) : String(error);
  return code ? `${code}: ${message}` : message;
}

async function syncOneCloudImage(kind, id, storagePath, sourceUrl, force) {
  const key = imageCacheKey(kind, id);

  if (!force && isKnownMissingCloudImage(kind, id)) {
    return { ok: false, skipped: true, key, kind, id, errorMessage: 'Cloud image is missing; using placeholder/local cache.' };
  }

  const descriptor = await cloudImageDescriptor(kind, id, storagePath, sourceUrl);
  if (!descriptor) return { ok: false, skipped: true, key, kind, id, errorMessage: 'No image descriptor.' };
  if (descriptor.missing) {
    return { ok: false, skipped: true, key, kind, id, errorMessage: 'Cloud image is missing; using placeholder/local cache.' };
  }

  const existing = await getCachedImageRecordAsync(key);
  const existingUrl = existing && existing.dataUrl ? existing.dataUrl : (getCachedLocalImage(key) || '');
  const samePath = existing && descriptor.storagePath && existing.storagePath === descriptor.storagePath;
  const sameVersion = samePath && descriptor.updatedAt && existing.updatedAt && descriptor.updatedAt === existing.updatedAt;
  if (!force && existingUrl && (sameVersion || (samePath && !descriptor.updatedAt))) {
    imageMemoryCache.set(key, existingUrl);
    return { ok: true, downloaded: false, key, kind, id };
  }

  try {
    const result = await downloadCloudImageDataUrl(descriptor);
    await cacheLocalImageWithMeta(key, result.data, descriptor);
    return { ok: true, downloaded: true, key, kind, id, method: result.method, attempts: result.attempts };
  } catch (e) {
    console.warn('Image sync failed:', kind, id, e);
    return {
      ok: false,
      skipped: false,
      key,
      kind,
      id,
      error: e,
      errorMessage: formatImageSyncError(e),
      attempts: e && e.syncAttempts ? e.syncAttempts : []
    };
  }
}

async function storageItemDescriptor(item) {
  if (!item) return null;
  try {
    const meta = await item.getMetadata();
    const sourceUrl = '';
    return {
      storagePath: (meta && meta.fullPath) ? String(meta.fullPath) : String(item.fullPath || ''),
      sourceUrl: sourceUrl || '',
      updatedAt: meta && meta.updated ? String(meta.updated) : ''
    };
  } catch (e) {
    console.warn('Could not read Storage image metadata:', item && item.fullPath, e);
    return null;
  }
}

async function discoverStorageImageInventory() {
  const found = [];
  if (!FIREBASE_ENABLED || !currentSchoolId || !firebase.storage) return found;

  const schoolBase = `schools/${currentSchoolId}`;

  // Logo: deterministic v21+ location. Check Storage directly rather than
  // depending on Firestore logo metadata being present.
  try {
    const item = storageRef(`${schoolBase}/logos/school-logo`);
    const d = await storageItemDescriptor(item);
    if (d) found.push(Object.assign({ kind: 'logo', id: 'school', storageSource: 'storage' }, d));
  } catch (e) {}

  // Staff signatures: deterministic filename is the Staff ID.
  try {
    const knownStaffIds = new Set(DB.get(KEYS.staff, []).map(s => String(s.id || '').trim()).filter(Boolean));
    const result = await storageRef(`${schoolBase}/signatures`).listAll();
    for (const item of (result.items || [])) {
      const staffId = String(item.name || '').trim();
      if (!staffId || !knownStaffIds.has(staffId)) continue;
      const d = await storageItemDescriptor(item);
      if (d) found.push(Object.assign({ kind: 'staff', id: staffId, storageSource: 'storage' }, d));
    }
  } catch (e) {
    console.warn('Could not discover staff signatures in Storage:', e);
  }

  // Student photos: list only classes this account can read. The deterministic
  // filename is the Student ID, allowing Storage to repair missing Firestore
  // photo metadata.
  const classIds = Array.from(accessibleClassIds());
  const knownStudents = DB.get(KEYS.students, []);
  for (const classId of classIds) {
    const studentIds = new Set(knownStudents.filter(s => String(s.classId || '') === String(classId)).map(s => String(s.id || '').trim()).filter(Boolean));
    try {
      const result = await storageRef(`${schoolBase}/student-photos/${classId}`).listAll();
      for (const item of (result.items || [])) {
        const studentId = String(item.name || '').trim();
        // Ignore legacy/randomly named duplicate Storage objects. Only a
        // deterministic Student ID can be safely mapped back to a student.
        if (!studentId || !studentIds.has(studentId)) continue;
        const d = await storageItemDescriptor(item);
        if (d) found.push(Object.assign({ kind: 'student', id: studentId, classId: String(classId), storageSource: 'storage' }, d));
      }
    } catch (e) {
      console.warn('Could not discover student photos for class:', classId, e);
    }
  }

  return found;
}

function mergeImageInventoryItems(baseItems, storageItems) {
  const map = new Map();
  (baseItems || []).forEach(item => {
    if (!item || !item.kind || !item.id) return;
    map.set(`${item.kind}__${item.id}`, Object.assign({}, item));
  });

  // Storage is authoritative for the actual binary. If Storage discovery finds
  // an asset, prefer that exact path over stale or missing Firestore metadata.
  (storageItems || []).forEach(item => {
    if (!item || !item.kind || !item.id) return;
    const key = `${item.kind}__${item.id}`;
    const existing = map.get(key) || {};
    map.set(key, Object.assign({}, existing, item, { storageSource: 'storage' }));
  });
  return Array.from(map.values());
}

async function repairCloudImageMetadata(inventory) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !isHeadTeacher()) return 0;
  let repaired = 0;

  for (const item of (inventory || [])) {
    if (!item || !item.storagePath) continue;
    try {
      if (item.kind === 'logo') {
        const snap = await schoolRef().get();
        const profile = snap.exists ? (snap.data().profile || {}) : {};
        if (profile.logoStoragePath !== item.storagePath || profile.logoUrl) {
          await saveCloudImageReference('logo','school',item.storagePath,{storagePath:String(profile.logoStoragePath||''),sourceUrl:String(profile.logoUrl||'')});
          repaired++;
        }
      } else if (item.kind === 'staff') {
        const ref = staffRef(item.id);
        const snap = await ref.get();
        if (!snap.exists) continue;
        const current = snap.data() || {};
        if (current.signatureStoragePath !== item.storagePath || current.signatureUrl) {
          await saveCloudImageReference('staff',item.id,item.storagePath,{storagePath:String(current.signatureStoragePath||''),sourceUrl:String(current.signatureUrl||'')});
          repaired++;
        }
      } else if (item.kind === 'student') {
        const ref = studentRef(item.id);
        const snap = await ref.get();
        if (!snap.exists) continue;
        const current = snap.data() || {};
        if (item.classId && current.classId && String(current.classId) !== String(item.classId)) continue;
        if (current.photoStoragePath !== item.storagePath || current.photoUrl) {
          await saveCloudImageReference('student',item.id,item.storagePath,{storagePath:String(current.photoStoragePath||''),sourceUrl:String(current.photoUrl||'')});
          repaired++;
        }
      }
    } catch (e) {
      console.warn('Could not repair cloud image metadata:', item.kind, item.id, e);
    }
  }
  return repaired;
}

async function getCloudImageInventory(options) {
  const opts = options || {};
  const firestoreItems = [];
  if (!FIREBASE_ENABLED || !currentSchoolId) return firestoreItems;

  // v32: Firestore imageAssets is the authoritative manifest. Every browser
  // can read the same manifest without needing permission to list Storage
  // folders. This is the cloud-to-browser synchronization contract.
  try {
    const snap = await pullImageAssetsForAccess();
    snap.forEach(doc => {
      const a = doc.data() || {};
      if (!a.kind || !a.recordId || !a.storagePath) return;
      firestoreItems.push({
        kind: String(a.kind),
        id: String(a.recordId),
        classId: a.classId || '',
        storagePath: String(a.storagePath || ''),
        sourceUrl: String(a.sourceUrl || ''),
        storageUpdatedAt: String(a.storageUpdatedAt || ''),
        storageSource: 'manifest'
      });
    });
  } catch (e) {
    console.warn('Could not read Firestore image manifest:', e);
  }

  // Compatibility/repair: seed the manifest from image metadata that already
  // exists on the normal school records. This is safe because the same access
  // rules already govern these records. It lets v32 migrate existing installs
  // without requiring Storage folder-list permission.
  const canRepairAll = isHeadTeacher();
  try {
    const schoolDoc = await schoolRef().get();
    const profile = schoolDoc.exists ? (schoolDoc.data().profile || {}) : {};
    if (profile.logoStoragePath || profile.logoUrl) {
      const item = { kind: 'logo', id: 'school', storagePath: profile.logoStoragePath || '', sourceUrl: profile.logoUrl || '', storageSource: 'firestore' };
      if (!firestoreItems.some(x => x.kind === item.kind && x.id === item.id) && item.storagePath) firestoreItems.push(item);
    }
  } catch (e) { console.warn('Could not read school image metadata:', e); }

  try {
    const all = canRepairAll;
    const classIds = all ? null : classIdsForCloudSync();
    const studentsSnap = await pullStudentsForAccess(all, classIds);
    studentsSnap.forEach(d => {
      const s = d.data() || {};
      if (!(s.photoStoragePath || s.photoUrl)) return;
      const item = { kind: 'student', id: d.id, storagePath: s.photoStoragePath || '', sourceUrl: s.photoUrl || '', classId: s.classId || '', storageSource: 'firestore' };
      if (!firestoreItems.some(x => x.kind === item.kind && x.id === item.id)) firestoreItems.push(item);
    });
  } catch (e) { console.warn('Could not read student image metadata:', e); }

  try {
    const staffSnap = await pullSubcollection('staff', null);
    staffSnap.forEach(d => {
      const s = d.data() || {};
      if (!(s.signatureStoragePath || s.signatureUrl)) return;
      const item = { kind: 'staff', id: d.id, storagePath: s.signatureStoragePath || '', sourceUrl: s.signatureUrl || '', storageSource: 'firestore' };
      if (!firestoreItems.some(x => x.kind === item.kind && x.id === item.id)) firestoreItems.push(item);
    });
  } catch (e) { console.warn('Could not read staff image metadata:', e); }

  // Head Teachers can repair manifest records from existing Firestore metadata.
  // Teachers only repair assets they are allowed to manage (student photos).
  const manifestKeys = new Set(firestoreItems.filter(x => x.storageSource === 'manifest').map(x => `${x.kind}__${x.id}`));
  for (const item of firestoreItems.slice()) {
    if (!item.storagePath || manifestKeys.has(`${item.kind}__${item.id}`)) continue;
    const allowed = item.kind === 'student' ? requireImageAssetWriteAccess(item) : canRepairAll;
    if (!allowed) continue;
    try {
      await upsertImageManifest(item.kind, item.id, {
        classId: item.classId || '',
        storagePath: item.storagePath,
        sourceUrl: item.sourceUrl || '',
        storageUpdatedAt: item.storageUpdatedAt || new Date().toISOString()
      });
    } catch (e) {
      console.warn('Could not seed image manifest:', item.kind, item.id, e);
    }
  }

  // Legacy deterministic-path probing is intentionally opt-in. Normal startup,
  // background sync, and Sync Center checks must never probe every student
  // photo one-by-one because stale/missing files can create a long 404 queue.
  // A future explicit repair action may call getCloudImageInventory({ probeLegacy: true }).
  if (opts.probeLegacy === true) {
    // v32 legacy recovery: when old versions uploaded an image using the
    // deterministic path but failed to create its manifest entry, probe the
    // exact known path for each authorized record. This does NOT list Storage
    // folders and therefore does not require broad Storage list permission.
    try {
      const all = isHeadTeacher();
      const classIds = all ? null : classIdsForCloudSync();
      const students = DB.get(KEYS.students, []);
      for (const st of students) {
        if (!st || !st.id || !st.classId) continue;
        if (!all && !classIds.has(st.classId)) continue;
        const path = `schools/${currentSchoolId}/student-photos/${st.classId}/${st.id}`;
        try {
          const ref = storageRef(path);
          const meta = await ref.getMetadata();
          const url = '';
          await upsertImageManifest('student', st.id, {
            classId: st.classId, storagePath: path, sourceUrl: url,
            storageUpdatedAt: meta && meta.updated ? String(meta.updated) : new Date().toISOString()
          });
        } catch (e) {}
      }
      const staff = DB.get(KEYS.staff, []);
      if (all) {
        for (const st of staff) {
          if (!st || !st.id) continue;
          const path = `schools/${currentSchoolId}/signatures/${st.id}`;
          try {
            const ref = storageRef(path);
            const meta = await ref.getMetadata();
            const url = '';
            await upsertImageManifest('staff', st.id, {
              storagePath: path, sourceUrl: url,
              storageUpdatedAt: meta && meta.updated ? String(meta.updated) : new Date().toISOString()
            });
          } catch (e) {}
        }
      }
      const logoPath = `schools/${currentSchoolId}/logos/school-logo`;
      try {
        const ref = storageRef(logoPath);
        const meta = await ref.getMetadata();
        const url = '';
        await upsertImageManifest('logo', 'school', {
          storagePath: logoPath, sourceUrl: url,
          storageUpdatedAt: meta && meta.updated ? String(meta.updated) : new Date().toISOString()
        });
      } catch (e) {}
    } catch (e) {
      console.warn('Could not probe deterministic legacy image paths:', e);
    }
  }

  // Re-read the manifest after seeding/probing so the returned inventory
  // represents exactly what every browser will use for synchronization.
  try {
    const snap = await pullImageAssetsForAccess();
    const manifest = [];
    snap.forEach(doc => {
      const a = doc.data() || {};
      if (!a.kind || !a.recordId || !a.storagePath) return;
      manifest.push({
        kind: String(a.kind), id: String(a.recordId), classId: a.classId || '',
        storagePath: String(a.storagePath), sourceUrl: String(a.sourceUrl || ''),
        storageUpdatedAt: String(a.storageUpdatedAt || ''), storageSource: 'manifest'
      });
    });
    return manifest;
  } catch (e) {
    // If manifest access fails, fall back to metadata-derived items rather than
    // making reports unusable.
    return firestoreItems.filter(x => x.storagePath);
  }
}

function requireImageAssetWriteAccess(item) {
  if (!item || item.kind !== 'student') return false;
  return isHeadTeacher() || (item.classId && canAccessClass(item.classId));
}


function dataUrlToBlob(dataUrl) {
  const value = String(dataUrl || '');
  const match = value.match(/^data:([^;,]+)(?:;[^,]*)?,(.*)$/i);
  if (!match) return null;
  const mime = match[1] || 'application/octet-stream';
  const body = match[2] || '';
  try {
    const binary = atob(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  } catch (e) {
    return null;
  }
}

async function getKnownLocalImageCandidates() {
  const candidates = [];
  const add = async (kind, id, path, extra) => {
    if (!id) return;
    const key = imageCacheKey(kind, id);
    const rec = await getCachedImageRecordAsync(key);
    const dataUrl = rec && rec.dataUrl ? String(rec.dataUrl) : '';
    if (!isDataImage(dataUrl)) return;
    candidates.push(Object.assign({ kind, id: String(id), cacheKey: key, dataUrl }, extra || {}));
  };

  await add('logo', 'school', `schools/${currentSchoolId}/logos/school-logo`);

  const staff = DB.get(KEYS.staff, []);
  for (const st of staff) {
    if (!st || !st.id) continue;
    await add('staff', st.id, `schools/${currentSchoolId}/signatures/${st.id}`, {
      name: st.name || '', role: st.role || ''
    });
  }

  const students = DB.get(KEYS.students, []);
  for (const st of students) {
    if (!st || !st.id || !st.classId) continue;
    await add('student', st.id, `schools/${currentSchoolId}/student-photos/${st.classId}/${st.id}`, {
      classId: String(st.classId), name: st.name || ''
    });
  }
  return candidates;
}

async function publishLocalImagesToCloud() {
  if (!FIREBASE_ENABLED || !currentSchoolId) throw new Error('No active school cloud session.');
  if (!isHeadTeacher()) throw new Error('Only the Head Teacher can recover local images to the cloud.');

  const candidates = await getKnownLocalImageCandidates();
  if (!candidates.length) return { found: 0, published: 0, skipped: 0, failed: 0, details: [] };

  // Only use the Firestore manifest to decide whether an asset is already
  // registered. We deliberately do not list Storage folders. This preserves
  // the least-privilege Storage rules introduced in v32.
  let manifest = [];
  try {
    const snap = await pullImageAssetsForAccess();
    snap.forEach(doc => {
      const a = doc.data() || {};
      if (a.kind && a.recordId) manifest.push({ kind: String(a.kind), id: String(a.recordId), storagePath: String(a.storagePath || '') });
    });
  } catch (e) {
    throw new Error('Could not read the Firestore image manifest: ' + (e.message || e));
  }
  const registered = new Set(manifest.map(x => `${x.kind}__${x.id}`));

  let published = 0, skipped = 0, failed = 0;
  const details = [];
  for (const item of candidates) {
    const key = `${item.kind}__${item.id}`;
    if (registered.has(key)) {
      skipped++;
      details.push(`${item.kind}:${item.id} already registered`);
      continue;
    }

    const blob = dataUrlToBlob(item.dataUrl);
    if (!blob) {
      failed++;
      details.push(`${item.kind}:${item.id} invalid local image`);
      continue;
    }

    let storagePath = '';
    if (item.kind === 'logo') storagePath = `schools/${currentSchoolId}/logos/school-logo`;
    else if (item.kind === 'staff') storagePath = `schools/${currentSchoolId}/signatures/${item.id}`;
    else if (item.kind === 'student') storagePath = `schools/${currentSchoolId}/student-photos/${item.classId}/${item.id}`;
    if (!storagePath) {
      failed++;
      details.push(`${item.kind}:${item.id} no deterministic path`);
      continue;
    }

    try {
      const ref = storageRef(storagePath);
      await ref.put(blob, { contentType: blob.type || 'image/png', customMetadata: { schoolhubPrivateImage: 'true' } });
      const url = '';
      const meta = await ref.getMetadata();
      const updatedAt = meta && meta.updated ? String(meta.updated) : new Date().toISOString();

      const payload = {
        storagePath,
        sourceUrl: url,
        storageUpdatedAt: updatedAt,
        recoveredFromLocal: true,
        recoveredAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      if (item.kind === 'student') payload.classId = item.classId || '';
      await saveCloudImageReference(item.kind,item.kind==='logo'?'school':item.id,storagePath);
      await upsertImageManifest(item.kind, item.id, payload);

      registered.add(key);
      published++;
      details.push(`${item.kind}:${item.id} registered`);
    } catch (e) {
      failed++;
      details.push(`${item.kind}:${item.id} failed: ${e.message || e}`);
    }
  }
  return { found: candidates.length, published, skipped, failed, details };
}

async function syncImagesFromCloud(options) {
  const opts = options || {};
  if (!FIREBASE_ENABLED || !currentSchoolId) return { total: 0, local: 0, downloaded: 0, failed: 0, skipped: 0, repaired: 0, details: [] };
  const inventory = await getCloudImageInventory({ probeLegacy: false });
  const repaired = await repairCloudImageMetadata(inventory);
  let downloaded = 0, failed = 0, skipped = 0, local = 0;
  const details = [];

  // Sequential downloads are deliberate. They reduce memory pressure on mobile
  // browsers and prevent several large images from being decoded simultaneously.
  for (const item of inventory) {
    const result = await syncOneCloudImage(item.kind, item.id, item.storagePath, item.sourceUrl, !!opts.force);
    const label = `${item.kind}:${item.id}`;
    if (result.ok) {
      local++;
      if (result.downloaded) {
        downloaded++;
        details.push({ kind: item.kind, id: item.id, status: 'downloaded', method: result.method || '' });
      } else {
        skipped++;
        details.push({ kind: item.kind, id: item.id, status: 'already-local', method: '' });
      }
    } else if (!result.skipped) {
      failed++;
      details.push({ kind: item.kind, id: item.id, status: 'failed', error: result.errorMessage || 'Unknown error', attempts: result.attempts || [] });
    } else {
      details.push({ kind: item.kind, id: item.id, status: 'skipped', error: result.errorMessage || '' });
    }
  }

  localStorage.setItem(LAST_IMAGE_SYNC_KEY, String(Date.now()));
  return { total: inventory.length, local, downloaded, failed, skipped, repaired, details };
}

function startBackgroundImageSync(token, uid, schoolId) {
  if (!FIREBASE_ENABLED || !schoolId) return;
  Promise.resolve().then(async () => {
    if (!isCurrentSession(token, uid, schoolId)) return;
    try {
      const result = await syncImagesFromCloud({ force: false });
      if (!isCurrentSession(token, uid, schoolId)) return;
      // Refresh lightweight status indicators without repainting the whole
      // dashboard or changing the active view.
      const lastEl = document.getElementById('syncLastImage');
      if (lastEl) lastEl.textContent = getLastImageSyncText();
    } catch (e) {
      if (!isCurrentSession(token, uid, schoolId)) return;
      console.warn('Background image sync failed:', e);

    }
  });
}

function getLastImageSyncText() {
  const raw = localStorage.getItem(LAST_IMAGE_SYNC_KEY);
  return raw ? new Date(Number(raw)).toLocaleString() : 'never';
}

async function uploadSchoolAsset(file, kind, id) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !file) return '';
  const path = schoolAssetPath(file, kind, id);
  if (!path) throw new Error('Could not determine the Firebase Storage path.');

  const ref = storageRef(path);
  let lastError = null;

  // Retry the upload; private images are subsequently read by storagePath.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await ref.put(file, { contentType: file.type || 'application/octet-stream', customMetadata: { schoolhubPrivateImage: 'true' } });
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      if (attempt < 3) await new Promise(r => setTimeout(r, attempt * 500));
    }
  }
  if (lastError) throw lastError;
  return '';

}

function persistStaffSignature(staffId, url, storagePath) {
  if (!FIREBASE_ENABLED || !currentSchoolId || !staffId) return Promise.resolve();
  if (!isHeadTeacher()) return Promise.resolve();
  return saveCloudImageReference('staff',staffId,storagePath||'');
}

function removeStorageFile(url) {
  if (!url || !FIREBASE_ENABLED) return Promise.resolve();
  try {
    return firebase.storage().refFromURL(url).delete().catch(() => {});
  } catch (e) {
    return Promise.resolve();
  }
}

function removeStoragePath(path) {
  if (!path || !FIREBASE_ENABLED) return Promise.resolve();
  try {
    return storageRef(path).delete().catch(() => {});
  } catch (e) {
    return Promise.resolve();
  }
}

function cloudChunk(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

function deletionVersionsKey() { return 'arc_deletion_versions__' + currentSchoolId; }
function recordDeletionVersion(field, key) {
  return DB.get(deletionVersionsKey(), {})[field + '__' + cloudKey(key)] || null;
}
function rememberDeletions(items) {
  const versions = DB.get(deletionVersionsKey(), {});
  items.forEach(item => { versions[item.collection + '__' + item.id] = item.version || 'legacy-deletion'; });
  localStorage.setItem(deletionVersionsKey(), JSON.stringify(versions));
}
function forgetDeletionVersions(field,ids){
  const versions=DB.get(deletionVersionsKey(),{});
  for(const id of ids)delete versions[field+'__'+cloudKey(id)];
  localStorage.setItem(deletionVersionsKey(),JSON.stringify(versions));
}
function commitChunks(ops, maxBatchSize = 220) {
  if (!ops.length) return Promise.resolve();
  const batchSize = Math.max(1, Math.min(500, Math.floor(Number(maxBatchSize) || 220)));
  const chunks = cloudChunk(ops, batchSize);
  return chunks.reduce((p, chunk) => p.then(() => {
    const batch = firebase.firestore().batch();
    chunk.forEach(op => op(batch));
    return batch.commit();
  }), Promise.resolve());
}

function stripImagesForCloud(field, value) {
  // Firebase Storage owns binary/image data. Firestore records must contain
  // only lightweight metadata/URLs. This sanitizer accepts either a whole
  // collection array or a single record because imports sanitize each record.
  const cleanStudent = student => {
    const c = Object.assign({}, student || {});
    delete c.photo;
    // Older builds could accidentally copy a data URL into photoUrl. Never
    // send that inline image back to Firestore.
    if (isDataImage(c.photoUrl)) c.photoUrl = '';
    return c;
  };
  const cleanStaff = staff => {
    const c = Object.assign({}, staff || {});
    delete c.signature;
    // Older builds could accidentally copy a data URL into signatureUrl.
    if (isDataImage(c.signatureUrl)) c.signatureUrl = '';
    return c;
  };

  if (field === 'students') {
    return Array.isArray(value) ? value.map(cleanStudent) : cleanStudent(value);
  }
  if (field === 'staff') {
    return Array.isArray(value) ? value.map(cleanStaff) : cleanStaff(value);
  }
  if (field === 'settings' && value && typeof value === 'object') {
    const c = Object.assign({}, value);
    delete c.logo;
    if (isDataImage(c.logoUrl)) c.logoUrl = '';
    return c;
  }
  return value;
}

function mergeLocalImage(field, cloudValue, id) {
  if (field === 'students') {
    const local = DB.get(KEYS.students, []).find(s => s.id === id);
    const cached = getCachedLocalImage(imageCacheKey('student', id));
    return Object.assign({}, cloudValue, { photo: (local && isDataImage(local.photo) ? local.photo : '') || cached || '' });
  }
  if (field === 'staff') {
    const local = DB.get(KEYS.staff, []).find(s => s.id === id);
    const cached = getCachedLocalImage(imageCacheKey('staff', id));
    return Object.assign({}, cloudValue, { id: String(id), signature: (local && isDataImage(local.signature) ? local.signature : '') || cached || '' });
  }
  return cloudValue;
}

function classIdsForCloudSync() {
  return new Set(accessibleClassIds());
}

function gradeEntriesForClass(classId, grades) {
  const out = {};
  Object.keys(grades || {}).forEach(key => {
    if (key.indexOf(classId + '__') === 0) out[key] = grades[key];
  });
  return out;
}

function remarkEntriesForClass(classId, remarks) {
  const out = {};
  Object.keys(remarks || {}).forEach(key => {
    if (key.indexOf(classId + '__') === 0) out[key] = remarks[key];
  });
  return out;
}

function migrateLegacySchoolDocument() {
  if (!isHeadTeacher() || !currentSchoolId) return Promise.resolve(false);
  return safetyCall('migrateSchoolLegacy', {expectedSchoolId:currentSchoolId}).then(result => result.migrated);
}

function pullSubcollection(name, allowedIds) {
  const ref = schoolRef().collection(name);
  if (allowedIds === null) return ref.get();
  const ids = Array.from(allowedIds);
  if (!ids.length) return Promise.resolve({ empty: true, forEach: function() {} });
  return Promise.all(ids.map(id => ref.doc(id).get())).then(docs => ({
    empty: docs.length === 0,
    forEach: fn => docs.forEach(d => { if (d.exists) fn(d); })
  }));
}


function pullStudentsForAccess(all, classIds) {
  if (all) return schoolRef().collection('students').get();
  const ids = Array.from(classIds || []);
  if (!ids.length) return Promise.resolve({ empty: true, forEach: function() {} });
  return Promise.all(ids.map(classId =>
    schoolRef().collection('students').where('classId', '==', classId).get()
  )).then(snaps => {
    const docs = [];
    snaps.forEach(snap => snap.forEach(d => docs.push(d)));
    return { empty: docs.length === 0, forEach: fn => docs.forEach(fn) };
  });
}

function pullGradesForAccess(all, classIds) {
  if (all) return schoolRef().collection('grades').get();
  const ids = Array.from(classIds || []);
  if (!ids.length) return Promise.resolve({ empty: true, forEach: function() {} });
  return Promise.all(ids.map(classId =>
    schoolRef().collection('grades').where('classId', '==', classId).get()
  )).then(snaps => {
    const docs = [];
    snaps.forEach(snap => snap.forEach(d => docs.push(d)));
    return { empty: docs.length === 0, forEach: fn => docs.forEach(fn) };
  });
}

function pullAttendanceForAccess(all, classIds) {
  if (all) return schoolRef().collection('attendance').get();
  const ids = Array.from(classIds || []);
  if (!ids.length) return Promise.resolve({ empty: true, forEach: function() {} });
  return Promise.all(ids.map(classId =>
    schoolRef().collection('attendance').where('classId', '==', classId).get()
  )).then(snaps => {
    const docs = [];
    snaps.forEach(snap => snap.forEach(d => docs.push(d)));
    return { empty: docs.length === 0, forEach: fn => docs.forEach(fn) };
  });
}

function safetyCall(name, data) {
  if (navigator.onLine === false || offlineAuthenticatedMode) return Promise.reject(new Error('Connect and reverify your account before this operation.'));
  return firebase.functions().httpsCallable(name)(data).then(result => result.data);
}
function redactCachedStaff() {
  const safe = DB.get(KEYS.staff, []).map(record => {
    const item = {id:record.id};
    ['name','role','signatureUrl','signatureStoragePath','isActive'].forEach(key => { if(record[key]!==undefined)item[key]=record[key]; });
    return item;
  });
  DB.set(KEYS.staff, safe, {skipCloudSync:true});
}
function pullStaffForAccess(all) {
  if (all) return pullSubcollection('staff', null);
  return safetyCall('getSchoolReportStaff', {}).then(result => ({forEach: fn => result.staff.forEach(item => fn({id:item.id,data:()=>item}))}));
}
function pullImageAssetsForAccess() {
  const ref=schoolRef().collection('imageAssets');
  if(isHeadTeacher())return ref.get();

  const sharedQuery=ref.where('kind','in',['logo','staff']).get();
  // Fetch student manifests by the current Student record ID rather than by
  // imageAssets.classId. A promoted/moved pupil may still have an older classId
  // in the manifest, but the current assigned-class teacher must still be able
  // to retrieve that pupil's photo.
  const studentIds=[...new Set(getAccessibleStudents({includeInactive:true}).map(student=>String(student.id||'')).filter(Boolean))];
  const studentReads=Promise.all(studentIds.map(id=>imageAssetRef('student',id).get()))
    .then(docs=>({forEach:fn=>docs.forEach(doc=>{if(doc.exists)fn(doc);})}));

  return Promise.all([sharedQuery,studentReads]).then(snaps=>{
    const seen=new Set();
    return {forEach:fn=>snaps.forEach(snap=>snap.forEach(doc=>{
      if(seen.has(doc.id))return;
      seen.add(doc.id);
      fn(doc);
    }))};
  });
}
function pullTeacherAttendanceForAccess(all) {
  if (!all && !canMarkStaffAttendance()) return Promise.resolve({ empty: true, forEach: function() {} });
  return schoolRef().collection('teacherAttendance').get();
}

function pullSchoolCalendarForAccess() {
  return schoolRef().collection('schoolCalendar').get();
}

function pullRemarksForAccess(all, classIds) {
  if (all) return schoolRef().collection('remarks').get();
  const ids = Array.from(classIds || []);
  if (!ids.length) return Promise.resolve({ empty: true, forEach: function() {} });
  return Promise.all(ids.map(classId =>
    schoolRef().collection('remarks').where('classId', '==', classId).get()
  )).then(snaps => {
    const docs = [];
    snaps.forEach(snap => snap.forEach(d => docs.push(d)));
    return { empty: docs.length === 0, forEach: fn => docs.forEach(fn) };
  });
}

/* ---------- v40 data-loss protection ---------- */
const V40_RECOVERY_PREFIX = 'arc_v40_recovery__';

function recoveryKey(schoolId) {
  return `${V40_RECOVERY_PREFIX}${String(schoolId || 'unknown')}`;
}

function backupLocalSchoolData(reason) {
  if (!currentSchoolId) return false;
  try {
    // Preserve the pre-repair snapshot before a smaller cache can replace it.
    const preservedKey = recoveryKey(currentSchoolId) + '__staff_repair_original';
    const previous = localStorage.getItem(recoveryKey(currentSchoolId));
    if (previous && localStorage.getItem(preservedKey) === null) localStorage.setItem(preservedKey, previous);
    const fields = ['settings','classes','subjects','students','grades','attendance','teacherAttendance','schoolCalendar','remarks','staff','activity','billing'];
    const snapshot = { version:'v40', schoolId:String(currentSchoolId), createdAt:new Date().toISOString(), reason:String(reason || 'cloud-pull'), data:{} };
    fields.forEach(field => {
      const key = KEYS[field];
      if (!key) return;
      const raw = localStorage.getItem(key);
      if (raw !== null) snapshot.data[field] = JSON.parse(raw);
    });
    localStorage.setItem(recoveryKey(currentSchoolId), JSON.stringify(snapshot));

    // Keep a rolling history of the last five pre-hydration snapshots. One
    // overwritten recovery slot is not enough when data loss is noticed days
    // later after several launches.
    const historyIndexKey = recoveryKey(currentSchoolId) + '__history_index';
    let history = [];
    try { history = JSON.parse(localStorage.getItem(historyIndexKey) || '[]'); } catch (e) {}
    const historyKey = recoveryKey(currentSchoolId) + '__history__' + Date.now();
    localStorage.setItem(historyKey, JSON.stringify(snapshot));
    history.push(historyKey);
    while (history.length > 5) {
      const oldKey = history.shift();
      try { localStorage.removeItem(oldKey); } catch (e) {}
    }
    localStorage.setItem(historyIndexKey, JSON.stringify(history));
    return true;
  } catch (e) {
    console.warn('v40 recovery backup could not be saved:', e);
    return false;
  }
}

function readLocalRecoveryBackup(schoolId) {
  try {
    const raw = localStorage.getItem(recoveryKey(schoolId || currentSchoolId));
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

function mergeRecordsById(localItems, cloudItems) {
  const map = new Map();
  (Array.isArray(localItems) ? localItems : []).forEach(item => {
    if (item && item.id != null) map.set(String(item.id), item);
  });
  (Array.isArray(cloudItems) ? cloudItems : []).forEach(item => {
    if (item && item.id != null) map.set(String(item.id), item);
  });
  return Array.from(map.values());
}

function mergeKeyedData(localValue, cloudValue) {
  const local = localValue && typeof localValue === 'object' && !Array.isArray(localValue) ? localValue : {};
  const cloud = cloudValue && typeof cloudValue === 'object' && !Array.isArray(cloudValue) ? cloudValue : {};
  return Object.assign({}, local, cloud);
}

// Older builds queued fresh-device defaults as user edits. Discard only
// entries with a null original value and an unchanged initialization default.
function discardUneditedSetupDefaults(){
  const defaults={teacherName:'',registeredEmisNumber:'',schoolName:'',address:'',email:'',logo:'',currentTerm:'Term 1',currentYear:'',attendanceOutOf:'',nextTermBegins:'',reportLayout:'standard',reportTheme:'bw',headTeacherId:'',termDates:{}};
  const value=DB.get(KEYS.settings,{}),bases=syncBaseValues.get(KEYS.settings)||{};
  if(String(value.schoolName||'').trim())return;
  const discard=dirtyIdsFor(KEYS.settings).filter(id=>Object.hasOwn(defaults,id)&&bases[id]===null&&JSON.stringify(value[id])===JSON.stringify(defaults[id]));
  if(discard.length)clearSyncDirty(KEYS.settings,discard);
}

function mergeCloudCollection(field, cloudItems, authoritative) {
  // v40 systemic data-loss guard:
  // Firestore absence is NOT proof of intentional deletion. Every hydration is
  // therefore a merge. Pending local edits win for matching IDs/keys, while
  // local-only records remain available for recovery instead of disappearing.
  if (field === 'settings') {
    discardUneditedSetupDefaults();
    const local = DB.get(KEYS.settings, {});
    const merged = Object.assign({}, local, cloudItems || {});
    if (!isTeacher()) dirtyIdsFor(KEYS.settings).forEach(id => { if (Object.prototype.hasOwnProperty.call(local, id)) merged[id] = local[id]; });
    DB.set(KEYS.settings, merged, {skipCloudSync:true});
    return;
  }
  const arrayFields = ['classes','subjects','students','staff'];
  if (arrayFields.indexOf(field) !== -1) {
    const incoming = Array.isArray(cloudItems) ? cloudItems : [];
    const local = DB.get(KEYS[field], []);
    const dirty = new Set(dirtyIdsFor(KEYS[field]));
    const merged = mergeRecordsById(local, incoming);
    const pending = new Map(local.filter(item => item && dirty.has(String(item.id))).map(item => [String(item.id), item]));
    DB.set(KEYS[field], merged.map(item => pending.get(String(item.id)) || item), {skipCloudSync:true});
    return;
  }
  const incoming = cloudItems && typeof cloudItems === 'object' && !Array.isArray(cloudItems) ? cloudItems : {};
  const local = DB.get(KEYS[field], {});
  const merged = mergeKeyedData(local, incoming);
  dirtyIdsFor(KEYS[field]).forEach(id => { if (Object.prototype.hasOwnProperty.call(local, id)) merged[id] = local[id]; });
  DB.set(KEYS[field], merged, {skipCloudSync:true});
}

function pullCloudData(sessionToken, { background = false } = {}) {
  if (!FIREBASE_ENABLED || !currentSchoolId) return Promise.resolve();
  const token = sessionToken == null ? sessionGeneration : sessionToken;
  const uid = currentUid;
  const schoolId = currentSchoolId;
  const valid = () => isCurrentSession(token, uid, schoolId);
  let hydrationAttemptActive = true;
  const hydrationValid = () => hydrationAttemptActive && valid();
  let duplicateRepair = null;
  if (!valid()) return Promise.resolve();
  cloudHydrationInProgress = true;
  // A verified workspace stays navigable during routine refresh. The hydration
  // barrier still blocks cloud writes; only initial session loading hides data.
  if (!background) sessionDataReady = false;
  cloudHydrationStatusError = '';
  updateOfflineModeBanner();
  const hydrationWatchdog = setTimeout(() => {
    if (!hydrationValid() || !cloudHydrationInProgress || sessionDataReady) return;
    const statusButton = document.getElementById('syncStatusBtn');
    if (statusButton) {
      statusButton.dataset.state = 'pending';
      statusButton.textContent = 'Still syncing';
      statusButton.title = 'The initial cloud check is taking longer than expected. Your local data remains available.';
      updateOfflineModeBanner('The initial cloud check is taking longer than expected. Your local data remains available.');
    }
  }, CORE_HYDRATION_SOFT_WARNING_MS);
  let hydrationDeadlineTimer = null;
  // A timer from before hydration could otherwise delete cloud records using
  // the temporarily empty local cache. Cancel every pending delayed push.
  Object.keys(pushTimers).forEach(rawKey => {
    clearTimeout(pushTimers[rawKey]);
    delete pushTimers[rawKey];
  });

  // v40: save a rollback snapshot before cloud data touches local storage.
  backupLocalSchoolData('before-cloud-pull');
  repairTeacherDefaultQueue();

  const hydrationWork = migrateLegacyImageLocalStorage()
    .then(() => migrateInlineImagesFromLocalRecords())
    .then(() => migrateLegacySchoolDocument())
    .then(() => {
    if (!hydrationValid()) return;
    const all = isHeadTeacher();
    const classIds = all ? null : classIdsForCloudSync();
    const subjectIds = all || (currentUserData?.formClassIds||[]).some(id=>canAccessClass(id)) ? null : new Set(currentAssignedSubjectIds || []);

    return Promise.all([
      schoolRef().get(),
      pullSubcollection('classes', classIds),
      pullSubcollection('subjects', subjectIds),
      pullStudentsForAccess(all, classIds),
      pullStaffForAccess(all),
      pullGradesForAccess(all, classIds),
      pullAttendanceForAccess(all, classIds),
      pullTeacherAttendanceForAccess(all),
      pullSchoolCalendarForAccess(),
      pullRemarksForAccess(all, classIds)
    ]).then(async results => {
      if (!hydrationValid()) return;
      const deleted = await schoolRef().collection('deletedRecords').get();
      if (!hydrationValid()) return;
      const tombstones = {};
      const deletionItems = [];
      deleted.forEach(doc => { const item=doc.data(); deletionItems.push(item); (tombstones[item.collection] ||= new Set()).add(localKeyFromCloudId(item.id)); });
      const schoolDoc = results[0];
      const classSnap = results[1];
      const subjectSnap = results[2];
      const studentSnap = results[3];
      const staffSnap = results[4];
      const gradeSnap = results[5];
      const attendanceSnap = results[6];
      const teacherAttendanceSnap = results[7];
      const schoolCalendarSnap = results[8];
      const remarkSnap = results[9];

      const schoolProfile = schoolDoc.exists ? (schoolDoc.data().profile || {}) : {};
      if (schoolDoc.exists) {
        const p = schoolProfile;
        const localSettings = DB.get(KEYS.settings, {});
        const mergedProfile = Object.assign({}, localSettings, p);
        // Keep an existing local image. Cloud URL/path are metadata only.
        const cachedLogo = getCachedLocalImage(imageCacheKey('logo', 'school'));
        if (cachedLogo) mergedProfile.logo = cachedLogo;
        mergeCloudCollection('settings', mergedProfile, true);
      }

      const classes = [];
      classSnap.forEach(d => classes.push(d.data()));
      mergeCloudCollection('classes', classes, all);

      // Firestore collection reads have no guaranteed display order. Use the
      // persisted order field, falling back to the existing local order for
      // older Phase 3 subject documents that predate this field.
      const localSubjects = DB.get(KEYS.subjects, []);
      const localOrder = new Map(localSubjects.map((s, i) => [s.id, subjectOrderValue(s, i)]));
      const subjects = [];
      subjectSnap.forEach(d => {
        const subject = Object.assign({}, d.data());
        if (!Number.isFinite(Number(subject.order))) subject.order = localOrder.has(d.id) ? localOrder.get(d.id) : subjects.length;
        subjects.push(subject);
      });
      ensureSubjectOrder(subjects);
      mergeCloudCollection('subjects', sortSubjectsByOrder(subjects), all);

      const students = [];
      studentSnap.forEach(d => {
        const s = d.data();
        if (all || classIds.has(s.classId)) students.push(mergeLocalImage('students', s, d.id));
      });
      if (all) {
        const localBeforeStudentPull = DB.get(KEYS.students, []);
        const localByClass = new Map();
        const cloudByClass = new Map();
        localBeforeStudentPull.forEach(s => localByClass.set(String(s.classId || ''), (localByClass.get(String(s.classId || '')) || 0) + 1));
        students.forEach(s => cloudByClass.set(String(s.classId || ''), (cloudByClass.get(String(s.classId || '')) || 0) + 1));
        const missingWholeClasses = Array.from(localByClass.entries()).filter(([classId, count]) => classId && count > 0 && !cloudByClass.has(classId));
        const suspiciousStudentPull = students.length < localBeforeStudentPull.length && missingWholeClasses.length > 0;
        // Fail closed on a suspiciously incomplete school-wide Students pull.
        // Keep the browser's pre-pull records visible, overlay the cloud copies,
        // and require explicit recovery before writing any missing records back.
        mergeCloudCollection('students', students, !suspiciousStudentPull);
        if (suspiciousStudentPull) {
          console.warn('Student cloud pull looked incomplete; preserved local student records for recovery.', {
            localCount: localBeforeStudentPull.length,
            cloudCount: students.length,
            missingClassIds: missingWholeClasses.map(([classId]) => classId)
          });
        }
      } else {
        mergeCloudCollection('students', students, false);
      }

      const staff = [];
      staffSnap.forEach(d => staff.push(mergeLocalImage('staff', d.data(), d.id)));
      if (all) mergeCloudCollection('staff', staff, true);
      else DB.set(KEYS.staff, staff, {skipCloudSync:true});

      // The Head Teacher is also teaching staff. Ensure the account has a
      // corresponding Staff record so teacher attendance includes the Head
      // Teacher and the average is not distorted.
      if (isHeadTeacher()) {
        try { await ensureHeadTeacherStaffRecord(); }
        catch (e) { console.warn('Could not ensure Head Teacher Staff record:', e); }
      }
      if (!hydrationValid()) return;

      // v27: image synchronization is deliberately NOT part of the login
      // critical path. The account, role, and core school data must become
      // usable immediately. Image synchronization runs in the background
      // after the dashboard is ready. Reports can fetch a missing image
      // on-demand from IndexedDB/Storage without blocking authentication.

      const grades = {};
      gradeSnap.forEach(d => {
        const key = localKeyFromCloudId(d.id);
        const classId = key.split('__')[0];
        if (all || classIds.has(classId)) grades[key] = (d.data() || {}).entries || {};
      });
      mergeCloudCollection('grades', grades, all);
      // Only a Head Teacher receives the complete subject and grade set. Run
      // the repair after cloud records and the local recovery cache have been
      // merged, so stale empty records cannot remain visible to that account.
      const mergedSubjects = DB.get(KEYS.subjects, []);
      const mergedGrades = DB.get(KEYS.grades, {});
      const cloudSubjectIds = new Set(subjects.map(subject => subject.id));
      // Never remove a local subject merely because it is absent from a cloud
      // snapshot. Absence may be an incomplete/older sync, not an intentional
      // deletion. Explicit subject deletion handles genuine removals.
      const staleSubjectRepair = { subjects: mergedSubjects, changed: false, removed: 0 };
      const nameRepair = all
        ? repairDuplicateSubjects(staleSubjectRepair.subjects, mergedGrades)
        : { subjects: sortSubjectsByOrder(mergedSubjects), grades: mergedGrades, changed: false };
      duplicateRepair = Object.assign({}, nameRepair, {
        changed: staleSubjectRepair.changed || nameRepair.changed,
        removed: staleSubjectRepair.removed + (nameRepair.removed || 0)
      });
      DB.set(KEYS.subjects, duplicateRepair.subjects, {skipCloudSync:true});
      if (duplicateRepair.changed) {
        console.info(`Merged ${duplicateRepair.removed} duplicate subject(s) and preserved ${duplicateRepair.movedScores} score part(s).`);
      }
      DB.set(KEYS.grades, duplicateRepair.grades, {skipCloudSync:true});

      const attendance = {};
      attendanceSnap.forEach(d => {
        const key = localKeyFromCloudId(d.id);
        const data = d.data() || {};
        const classId = data.classId || key.split('__')[0];
        if (all || classIds.has(classId)) attendance[key] = Object.assign({}, data, { entries: data.entries || {} });
      });
      mergeCloudCollection('attendance', attendance, all);
      rememberAttendanceCloudSnapshot('attendance', attendanceSnap);

      const teacherAttendance = {};
      teacherAttendanceSnap.forEach(d => {
        const key = localKeyFromCloudId(d.id);
        const data = d.data() || {};
        teacherAttendance[key] = Object.assign({}, data, { entries: data.entries || {} });
      });
      if (all || canMarkStaffAttendance()) mergeCloudCollection('teacherAttendance', teacherAttendance, true);
      if (all || canMarkStaffAttendance()) rememberAttendanceCloudSnapshot('teacherAttendance', teacherAttendanceSnap);

      const schoolCalendar = {};
      schoolCalendarSnap.forEach(d => {
        const key = localKeyFromCloudId(d.id);
        schoolCalendar[key] = Object.assign({}, d.data(), { date: (d.data() || {}).date || key.split('__').slice(-1)[0] });
      });
      mergeCloudCollection('schoolCalendar', schoolCalendar, true);

      const remarks = {};
      remarkSnap.forEach(d => {
        const key = localKeyFromCloudId(d.id);
        const classId = key.split('__')[0];
        if (all || classIds.has(classId)) remarks[key] = (d.data() || {}).entries || {};
      });
      mergeCloudCollection('remarks', remarks, all);
      if (!hydrationValid()) return;
      Object.entries(tombstones).forEach(([field, ids]) => {
        if (!KEYS[field]) return;
        const collectionResults = {classes:classSnap,subjects:subjectSnap,students:studentSnap,staff:staffSnap,grades:gradeSnap,attendance:attendanceSnap,teacherAttendance:teacherAttendanceSnap,schoolCalendar:schoolCalendarSnap,remarks:remarkSnap};
        const existing = new Set();
        collectionResults[field]?.forEach(doc => existing.add(localKeyFromCloudId(doc.id)));
        existing.forEach(id => ids.delete(id));
        const value = DB.get(KEYS[field], fieldDefault(field));
        const clean = Array.isArray(value) ? value.filter(item => !ids.has(String(item.id))) : Object.fromEntries(Object.entries(value).filter(([id]) => !ids.has(id)));
        DB.set(KEYS[field], clean, {skipCloudSync:true});
        clearSyncDirty(KEYS[field], Array.from(ids));
      });
      rememberDeletions(deletionItems.filter(item => !dirtyIdsFor(KEYS[item.collection]).includes(localKeyFromCloudId(item.id))));
      setLastSyncedNow();
    });
  });

  const hydrationDeadline = new Promise((_, reject) => {
    hydrationDeadlineTimer = setTimeout(() => {
      if (!hydrationValid()) return;
      hydrationAttemptActive = false;
      const error = new Error(`Cloud data check exceeded ${Math.round(CORE_HYDRATION_HARD_DEADLINE_MS / 1000)} seconds and was stopped. Your saved local data is still available.`);
      error.code = 'schoolhub/hydration-timeout';
      reject(error);
    }, CORE_HYDRATION_HARD_DEADLINE_MS);
  });

  return Promise.race([hydrationWork, hydrationDeadline]).catch(error => {
    if (valid()) cloudHydrationStatusError = String(error && error.message || error || 'Cloud data check failed.');
    throw error;
  }).finally(() => {
    hydrationAttemptActive = false;
    clearTimeout(hydrationWatchdog);
    clearTimeout(hydrationDeadlineTimer);
    // Whether the read succeeded, failed, or reached the hard deadline,
    // the barrier now has a real terminal state. Late Firestore responses
    // are ignored because hydrationValid() becomes false.
    if (valid()) {
      cloudHydrationInProgress = false;
      sessionDataReady = true;
      requestSchoolHubBackgroundSync('school-session-ready');
      syncableFields().forEach(field => {
        if (dirtyIdsFor(field.key).length) scheduleCloudPush(field.key);
      });
      if (duplicateRepair && duplicateRepair.changed) {
        scheduleCloudPush(KEYS.grades);
        scheduleCloudPush(KEYS.subjects);
      }
      updateOfflineModeBanner();
      refreshAttendanceSummaryIfVisible();
      if (typeof startLiveClassSync === 'function') startLiveClassSync();
      if (typeof startLiveStudentSync === 'function') startLiveStudentSync();
    }
  });
}

const pushTimers = {};
const fieldPushes = new Map();
function scheduleCloudPush(rawKey) {
  if (!FIREBASE_ENABLED || !currentSchoolId || currentStatus !== 'active') return;
  if (cloudHydrationInProgress || !sessionDataReady) return;
  const match = syncableFields().find(f => f.key === rawKey);
  if (!match) return;
  clearTimeout(pushTimers[rawKey]);
  const token = sessionGeneration, uidAtSchedule = currentUid, schoolAtSchedule = currentSchoolId;
  pushTimers[rawKey] = setTimeout(() => {
    delete pushTimers[rawKey];
    if (!isCurrentSession(token, uidAtSchedule, schoolAtSchedule) || cloudHydrationInProgress || !sessionDataReady) return;
    pushFieldToCloud(match).catch(err => {
      console.error('Cloud sync failed for', match.field, err);
      requestSchoolHubBackgroundSync('cloud-write-failed');
      updateOfflineModeBanner(err.message || 'Sync failed. Your local changes are preserved.');
    });
  }, 800);
}


async function saveEntityImport(field, records, previous) {
  const originals=new Map((previous||[]).filter(item=>item?.id!=null).map(item=>[String(item.id),item]));
  for(const record of records){
    const key=String(record.id),base=originals.get(key)||null;
    await safetyCall('saveSchoolEntity',{field,key,base:base?stripImagesForCloud(field,base):null,value:stripImagesForCloud(field,record),expectedSchoolId:currentSchoolId});
  }
}

function dirtyIdsFor(rawKey) {
  return Array.from(syncDirtyKeys.get(rawKey) || []);
}

function dirtyArrayRecords(rawKey, value, allowedIds) {
  const wanted = new Set(dirtyIdsFor(rawKey));
  return (Array.isArray(value) ? value : []).filter(item =>
    item && item.id != null &&
    wanted.has(String(item.id)) &&
    (!allowedIds || allowedIds.has(item.classId))
  );
}

function dirtyKeyedRecords(rawKey, value, allowedClassIds) {
  const wanted = new Set(dirtyIdsFor(rawKey));
  const out = {};
  Object.keys(value || {}).forEach(key => {
    if (!wanted.has(String(key))) return;
    if (allowedClassIds) {
      const classId = (value[key] && value[key].classId) || String(key).split('__')[0];
      if (!allowedClassIds.has(classId)) return;
    }
    out[key] = value[key];
  });
  return out;
}


function pushFieldToCloud(match) {
  // Serialize writes per school/field so an older response cannot overtake a newer edit.
  if (fieldPushes.has(match.key)) return fieldPushes.get(match.key);
  const token = sessionGeneration;
  const perform = () => token === sessionGeneration && syncableFields().some(field => field.field === match.field && field.key === match.key)
    ? performFieldPush(match) : Promise.resolve();
  const pending = (typeof runWithWorkerFieldLock === 'function' ? runWithWorkerFieldLock(match, perform) : perform()).then(result => {
    if (token === sessionGeneration) { syncErrors.delete(match.key); updateOfflineModeBanner(); if (typeof renderPendingSyncData === 'function') renderPendingSyncData(); }
    return result;
  }, error => {
    if (token === sessionGeneration) { syncErrors.set(match.key, {message:String(error.message || 'Data upload failed.'),code:String(error.code || '')}); updateOfflineModeBanner(); if (match.field === 'attendance' || match.field === 'teacherAttendance') refreshAttendanceSummaryIfVisible(); if (typeof renderPendingSyncData === 'function') renderPendingSyncData(); }
    throw error;
  });
  fieldPushes.set(match.key, pending);
  const cleanup = () => { if (fieldPushes.get(match.key) === pending) fieldPushes.delete(match.key); };
  pending.then(cleanup, cleanup);
  return pending;
}

function performFieldPush(match) {
  // Direct calls are safe and non-destructive. Automatic synchronization only
  // upserts records that DB.set marked dirty. It never compares whole local
  // collections with Firestore and never infers deletes from missing cache data.
  if (!FIREBASE_ENABLED || !currentSchoolId || currentStatus !== 'active' || offlineAuthenticatedMode || cloudHydrationInProgress || !sessionDataReady) return Promise.resolve();

  const field = match.field;
  const value = DB.get(match.key, fieldDefault(field));
  const dirtyIds = dirtyIdsFor(match.key);
  if (!dirtyIds.length) return Promise.resolve();

  const token = sessionGeneration, uidAtPush = currentUid, schoolAtPush = currentSchoolId;
  let pushedIds = [];
  let promise = Promise.resolve();

  if (['grades','attendance','teacherAttendance','remarks'].includes(field)) {
    const entries = dirtyKeyedRecords(match.key, value, field==='teacherAttendance'&&canMarkStaffAttendance()?null:isHeadTeacher()?null:classIdsForCloudSync());
    pushedIds = Object.keys(entries);
    const bases = syncBaseValues.get(match.key) || {};
    promise = Promise.all(pushedIds.map(key => safetyCall('saveSchoolRecord', {field,key,base:bases[key] || {},value:entries[key],deletionVersion:recordDeletionVersion(field,key),...(['attendance','teacherAttendance'].includes(field)?{correctionReason:attendanceCorrectionReason(match.key,key)}:{})})));
  } else if (field === 'settings') {
    if (!isHeadTeacher()) return Promise.resolve();
    discardUneditedSetupDefaults();
    const clean=stripImagesForCloud('settings',value);
    const bases=syncBaseValues.get(match.key)||{};
    pushedIds=dirtyIdsFor(match.key).filter(id=>Object.hasOwn(clean,id)&&id!=='teacherName');
    const ignored=dirtyIdsFor(match.key).filter(id=>!pushedIds.includes(id));
    if(ignored.length)clearSyncDirty(match.key,ignored);
    if(!pushedIds.length)return Promise.resolve();
    const changes=Object.fromEntries(pushedIds.map(id=>[id,clean[id]]));
    const base=Object.fromEntries(pushedIds.map(id=>[id,bases[id]??null]));
    promise=safetyCall('saveSchoolProfile',{changes,base});
  } else if (['classes','subjects','staff','students'].includes(field)) {
    if (field !== 'students' && !isHeadTeacher()) return Promise.resolve();
    const bases = syncBaseValues.get(match.key) || {};
    const items = dirtyArrayRecords(match.key, value, field === 'students' ? classIdsForCloudSync() : null);
    pushedIds = items.map(item => String(item.id));
    promise = Promise.all(items.map(item => {
      const key = String(item.id), base = Object.hasOwn(bases,key) ? bases[key] : null;
      return safetyCall('saveSchoolEntity', {field,key,base:base === null ? null : stripImagesForCloud(field,base),value:stripImagesForCloud(field,item),expectedSchoolId:currentSchoolId});
    }));
  } else if (field === 'schoolCalendar') {
    if (!isHeadTeacher()) return Promise.resolve();
    const entries = dirtyKeyedRecords(match.key, value, null);
    pushedIds = Object.keys(entries);
    const bases = syncBaseValues.get(match.key) || {};
    promise = Promise.all(pushedIds.map(key => safetyCall('saveSchoolEntity', {field,key,base:Object.hasOwn(bases,key)?bases[key]:null,value:entries[key],expectedSchoolId:currentSchoolId})));
  }

  const recordValue = (data, id) => Array.isArray(data)
    ? data.find(item => item && String(item.id) === id) : data && data[id];
  const sent = new Map(pushedIds.map(id => [id, stableSyncJson(recordValue(value, id))]));
  return promise.then(() => {
    if (!isCurrentSession(token, uidAtPush, schoolAtPush)) return;
    const latest = DB.get(match.key, fieldDefault(field));
    const unchanged = pushedIds.filter(id => stableSyncJson(recordValue(latest, id)) === sent.get(id));
    if (field === 'attendance' || field === 'teacherAttendance') unchanged.forEach(id => rememberAttendanceCloudRecord(field, id, recordValue(latest, id)));
    const bases = syncBaseValues.get(match.key) || {};
    pushedIds.filter(id => !unchanged.includes(id)).forEach(id => { bases[id] = JSON.parse(sent.get(id)); });
    syncBaseValues.set(match.key, bases);
    clearSyncDirty(match.key, unchanged);
    if (pushedIds.length) setLastSyncedNow();
    // Only retry edits made during this write; inaccessible records remain queued.
    if (unchanged.length < pushedIds.length) scheduleCloudPush(match.key);
  });
}

function syncableFields() {
  return [
    { field: 'settings', cloudField: 'profile', key: KEYS.settings },
    { field: 'classes', cloudField: 'classes', key: KEYS.classes },
    { field: 'subjects', cloudField: 'subjects', key: KEYS.subjects },
    { field: 'students', cloudField: 'students', key: KEYS.students },
    { field: 'grades', cloudField: 'grades', key: KEYS.grades },
    { field: 'attendance', cloudField: 'attendance', key: KEYS.attendance },
    { field: 'teacherAttendance', cloudField: 'teacherAttendance', key: KEYS.teacherAttendance },
    { field: 'schoolCalendar', cloudField: 'schoolCalendar', key: KEYS.schoolCalendar },
    { field: 'remarks', cloudField: 'remarks', key: KEYS.remarks },
    { field: 'staff', cloudField: 'staff', key: KEYS.staff }
  ];
}

function fieldDefault(field) {
  return (field === 'settings' || field === 'grades' || field === 'attendance' || field === 'teacherAttendance' || field === 'schoolCalendar' || field === 'remarks') ? {} : [];
}

function pushAllFieldsNow() {
  const token=sessionGeneration, uid=currentUid, school=currentSchoolId;
  return Promise.all(syncableFields().map(f => pushFieldToCloud(f))).then(() => {
    if(!isCurrentSession(token,uid,school))return;
    // The server finalizes the school schema after all pending fields succeed.
    // A direct document merge could bypass the guarded profile workflow.
    return migrateLegacySchoolDocument();
  }).then(() => {if(isCurrentSession(token,uid,school))setLastSyncedNow();});
}

async function flushPendingCloudWrites() {
  if (!FIREBASE_ENABLED || !currentSchoolId || currentStatus !== 'active') return;
  const token = sessionGeneration, uid = currentUid, school = currentSchoolId, failures = [];
  for (const field of syncableFields()) {
    if (!isCurrentSession(token, uid, school) || offlineAuthenticatedMode || currentStatus !== 'active') return;
    if (dirtyIdsFor(field.key).length) {
      try { await pushFieldToCloud(field); }
      catch (error) { failures.push(error); }
    }
  }
  if (!isCurrentSession(token, uid, school)) return;
  updateOfflineModeBanner();
  if (failures.length) throw failures[0];
}

async function flushAllSchoolHubWrites(skipPrimary = false) {
  const token = sessionGeneration, uid = currentUid, school = currentSchoolId, failures = [];
  const work = [...(skipPrimary ? [] : [() => flushPendingCloudWrites()]),
    () => typeof window.flushPendingSchoolFeeWrites === 'function' ? window.flushPendingSchoolFeeWrites() : undefined,
    () => typeof window.flushPendingSchoolOperationWrites === 'function' ? window.flushPendingSchoolOperationWrites() : undefined];
  for (const run of work) {
    if (!isCurrentSession(token, uid, school) || offlineAuthenticatedMode || currentStatus !== 'active') return;
    try { await run(); } catch (error) { failures.push(error); }
  }
  if (isCurrentSession(token, uid, school) && failures.length) throw failures[0];
}

async function runSchoolHubBackgroundSync(source = 'service-worker') {
  if (navigator.onLine === false || !FIREBASE_ENABLED || !currentUid || !currentSchoolId || currentStatus !== 'active') return false;
  if (!sessionReady || !sessionDataReady || cloudHydrationInProgress) return false;
  // A genuine browser online event is a new opportunity even if a previous
  // failed check scheduled a retry. Verification still gates every upload.
  if (source === 'online' && offlineAuthenticatedMode) reconnectRetryAt = 0;
  if (Date.now() < reconnectRetryAt) return false;
  try {
    // If this session crossed an offline boundary, preserve the v40 safeguard:
    // revalidate membership before any queued write is allowed to leave the device.
    const token = sessionGeneration, uid = currentUid, school = currentSchoolId;
    const refreshed = offlineAuthenticatedMode || ['app-visible','app-focus','app-resume','online','foreground-retry'].includes(source);
    if (offlineAuthenticatedMode) await revalidateAndSyncAfterReconnect();
    else if (['app-visible','app-focus','app-resume','online','foreground-retry','auth-session-recheck'].includes(source)) await revalidateAndSyncAfterReconnect(source === 'online' || source === 'auth-session-recheck');
    if (!isCurrentSession(token, uid, school) || !sessionReady || offlineAuthenticatedMode || currentStatus !== 'active') return false;
    await flushAllSchoolHubWrites(refreshed);
    if (!isCurrentSession(token, uid, school) || !sessionReady || offlineAuthenticatedMode || currentStatus !== 'active') return false;
    if (hasPendingSchoolHubSync()) {
      const needsReview = syncableFields().some(field => syncErrors.has(field.key) && dirtyIdsFor(field.key).length);
      if (!needsReview) await requestSchoolHubBackgroundSync(`${source}-remaining`);
      return false;
    }
    reconnectRetryAt = 0;
    reconnectRetryDelayMs = 30000;
    return true;
  } catch (error) {
    console.warn('Background synchronization could not finish:', error);
    if (isLikelyOfflineError(error) || navigator.onLine === false) {
      deferReconnectAfterFailure(error);
      return false;
    }
    // Permission/conflict failures remain in the existing queues for user review;
    // they are not converted into an automatic retry loop.
    updateOfflineModeBanner(error.message || 'Some changes still need attention.');
    return false;
  }
}
if (typeof window !== 'undefined') window.runSchoolHubBackgroundSync = runSchoolHubBackgroundSync;

async function revalidateAndSyncAfterReconnect(force = true) {
  const options=arguments[1]||{};
  // Overlapping online/resume events must await the same verification. A task
  // belonging to an earlier login or school must never block the new session.
  if (reconnectTask && reconnectTask.generation === sessionGeneration && reconnectTask.uid === currentUid && reconnectTask.school === currentSchoolId) return reconnectTask.promise;
  if (Date.now() < reconnectRetryAt && !options.userInitiated) return false;
  const verified = revalidateAndSyncAfterReconnect.verifiedContext;
  if (!force && !offlineAuthenticatedMode && sessionReady && sessionDataReady && verified &&
      isCurrentSession(verified.generation, verified.uid, verified.school) && Date.now() - verified.at < 300000) {
    // Sync Center flushes every queue after verification, including fees and
    // operations when a school-record write is blocked.
    if (!options.userInitiated) await flushPendingCloudWrites();
    return;
  }
  const task = { generation: sessionGeneration, uid: currentUid, school: currentSchoolId };
  reconnectTask = task;
  task.promise = performReconnectRecovery(options).finally(() => {
    if (reconnectTask === task) { reconnectTask = null; offlineReconnectInProgress = false; updateOfflineModeBanner(); }
  });
  return task.promise;
}

async function withSessionVerificationDeadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('Account verification timed out. Your changes remain saved for retry.');
        error.code = 'schoolhub/deadline-exceeded'; reject(error);
      }, SESSION_VERIFICATION_TIMEOUT_MS);
    })]);
  } finally { clearTimeout(timer); }
}

function resumeExistingSchoolHubSession(user) {
  if (!user || user.uid !== currentUid || !currentSchoolId || currentStatus !== 'active' || !sessionReady || !sessionDataReady) return false;
  runSchoolHubBackgroundSync('auth-session-recheck').catch(error => console.warn('Account recheck pending:', error));
  return true;
}

function refreshAfterReconnectWhenMenuCloses(refresh) {
  const menu = document.getElementById('profileDropdown');
  // Replace an older deferred refresh rather than accumulating reconnect work.
  refreshAfterReconnectWhenMenuCloses.observer?.disconnect();
  refreshAfterReconnectWhenMenuCloses.observer = null;
  if (!menu || menu.classList.contains('hidden')) { refresh(); return; }
  const observer = new MutationObserver(() => {
    if (!menu.classList.contains('hidden')) return;
    observer.disconnect();
    refreshAfterReconnectWhenMenuCloses.observer = null;
    // Finish the menu action first (including its navigation or dialog launch).
    setTimeout(refresh, 0);
  });
  refreshAfterReconnectWhenMenuCloses.observer = observer;
  observer.observe(menu, {attributes:true,attributeFilter:['class']});
}

async function performReconnectRecovery() {
  const options=arguments[0]||{};
  if (navigator.onLine === false || !FIREBASE_ENABLED || !currentUid || !currentSchoolId || currentStatus !== 'active' || !sessionReady || !sessionDataReady || cloudHydrationInProgress) {
    updateOfflineModeBanner();
    return;
  }
  const authUser = firebase.auth().currentUser;
  if (!authUser || authUser.uid !== currentUid) {
    updateOfflineModeBanner();
    return;
  }

  // Pausing writes for a routine account check does not mean the network disconnected.
  performReconnectRecovery.startedOffline = offlineAuthenticatedMode;
  offlineReconnectInProgress = true;
  offlineAuthenticatedMode = true; // Pause queued writes until this account is verified.
  updateOfflineModeBanner(performReconnectRecovery.startedOffline
    ? 'Rechecking your account before syncing changes saved offline.'
    : 'Checking your account and refreshing school data. Your changes remain saved.');

  const token = sessionGeneration;
  const uidBefore = currentUid;
  const schoolBefore = currentSchoolId;
  try {
    // Firebase refreshes expired credentials; no copied token is persisted.
    await withSessionVerificationDeadline(authUser.getIdToken());
    if (!isCurrentSession(token, uidBefore, schoolBefore)) return;
    const userDoc = await withSessionVerificationDeadline(firebase.firestore().collection('users').doc(uidBefore).get({source:'server'}));
    if (!isCurrentSession(token, uidBefore, schoolBefore)) return;
    let data = userDoc.exists ? userDoc.data() : null;
    if(window.SchoolHubServiceAccess)data=await withSessionVerificationDeadline(SchoolHubServiceAccess.verify(data));
    if(!isCurrentSession(token,uidBefore,schoolBefore))return;
    if(data?.status==='active'&&data.schoolId===schoolBefore&&String(data.email||'').trim().toLowerCase()!==String(authUser.email||'').trim().toLowerCase()){
      await withSessionVerificationDeadline(authUser.getIdToken(true));
      const result=await withSessionVerificationDeadline(firebase.functions().httpsCallable('synchronizeLoginEmail')({}));
      if(!isCurrentSession(token,uidBefore,schoolBefore))return;
      data={...data,email:result.data.email,pendingLoginEmail:result.data.pendingEmail};
    }
    if(data?.status==='active')window.SchoolHubServiceAccess?.watch(data,token,uidBefore);
    if (!data || data.status !== 'active' || !data.schoolId || data.schoolId !== schoolBefore) {
      clearVerifiedLocalSession(uidBefore);
      offlineAuthenticatedMode = false;
      sessionReady = false;
      sessionDataReady = false;
      hideSessionRestoring(); hideSyncingMessage();
      if (data && data.status === 'pending') {
        currentSchoolId = null; currentRole = data.role || 'teacher'; currentStatus = 'pending';
        hideAuthGate(); hideDisabledGate(); showPendingGate(data);
      } else if(data&&['removed','rejected'].includes(data.status)){
        currentSchoolId=null;currentRole=null;currentStatus=data.status;hideAuthGate();hidePendingGate();hideDisabledGate();showSchoolChoiceGate();
      } else if (data && data.status && data.status !== 'active') {
        currentSchoolId = null; currentRole = data.role || null; currentStatus = data.status;
        hideAuthGate(); hidePendingGate(); showDisabledGate();
      } else {
        resetWorkspaceState();
        renderAuthForm(); showAuthGate();
        setAuthError('Your school account could not be reverified. Sign in again when online.');
      }
      return;
    }

    const accessChanged=currentRole!==data.role||currentUserData?.canCollectFees!==data.canCollectFees||currentUserData?.canMarkStaffAttendance!==data.canMarkStaffAttendance||JSON.stringify(currentAssignedClassIds)!==JSON.stringify(data.assignedClassIds||[])||JSON.stringify(currentAssignedSubjectIds)!==JSON.stringify(data.assignedSubjectIds||[])||JSON.stringify(currentUserData?.formClassIds||[])!==JSON.stringify(data.formClassIds||[]);
    currentRole = data.role;
    currentStatus = 'active';
    currentAssignedClassIds = Array.isArray(data.assignedClassIds) ? data.assignedClassIds : [];
    currentAssignedSubjectIds = Array.isArray(data.assignedSubjectIds) ? data.assignedSubjectIds : [];
    currentUserData = data;
    saveVerifiedLocalSession(authUser, data);
    revalidateAndSyncAfterReconnect.verifiedContext = {generation:token,uid:uidBefore,school:schoolBefore,at:Date.now()};
    reconnectRetryAt = 0;
    reconnectRetryDelayMs = 30000;
    offlineAuthenticatedMode = false;
    sessionReady = true;
    sessionDataReady = true;
    cloudHydrationInProgress = false;

    if(options.metadataOnly&&!accessChanged&&!performReconnectRecovery.startedOffline)return;

    // Local offline edits go first so a cloud pull cannot overwrite them.
    await flushPendingCloudWrites();
    if (!isCurrentSession(token, uidBefore, schoolBefore)) return;

    await pullCloudData(token, { background: true });
    if (!isCurrentSession(token, uidBefore, schoolBefore)) return;

    // Routine recovery must not rebuild the page underneath an open account menu.
    // Read navigation when the refresh runs so a choice made during sync wins.
    refreshAfterReconnectWhenMenuCloses(() => {
      if (!isCurrentSession(token, uidBefore, schoolBefore)) return;
      const scrollX = window.scrollX, scrollY = window.scrollY;
      loadSettingsForm();
      refreshProfileMenu();
      renderHome(); renderClasses(); renderStudents(); renderSubjects(); renderStaff(); renderQuickAccessList();
      // This is an existing workspace, not a navigation or session restoration.
      // Keep the user's current view, open dialogs and scroll position intact.
      const view = currentVisibleViewName();
      if (isTeacher() && (['setup','admissions','staff','classes','subjects','billing','manage-teachers','communications'].includes(view) || (view==='fees'&&!canCollectSchoolFees()))) {
        showView('home'); // A changed role still removes access immediately.
      } else {
        if (view === 'grades' && (typeof preserveLiveGradeSheetAfterRecovery !== 'function' || !preserveLiveGradeSheetAfterRecovery())) renderGradesClassSelect();
        window.scrollTo(scrollX, scrollY);
      }
    });
    if (!options.userInitiated) startBackgroundImageSync(token, uidBefore, schoolBefore);
  } catch (error) {
    console.warn('Reconnect synchronization failed:', error);
    if (!isCurrentSession(token, uidBefore, schoolBefore)) return;
    if (isLikelyOfflineError(error)) { offlineAuthenticatedMode = true; deferReconnectAfterFailure(error); }
    if (['auth/user-disabled','auth/user-token-expired','auth/invalid-user-token'].includes(error.code)) {
      clearVerifiedLocalSession(uidBefore);
      sessionReady = false; sessionDataReady = false;
      hideSessionRestoring(); hideSyncingMessage(); hidePendingGate(); hideDisabledGate();
      renderAuthForm(); showAuthGate();
      setAuthError('Your sign-in needs renewing. Sign in again when online. Unsynced changes remain on this device.');
    }
  }
}

function setLastSyncedNow() {
  localStorage.setItem(LAST_SYNCED_KEY, String(Date.now()));
  const setupVisible = !document.getElementById('view-setup').classList.contains('hidden');
  if (setupVisible) renderCloudSyncStatus();
}

function renderCloudSyncStatus() {
  const wrap = document.getElementById('cloudSyncStatus');
  const btn = document.getElementById('syncNowBtn');
  const joinCodeWrap = document.getElementById('joinCodeDisplay');
  const joinCodeSection = document.getElementById('schoolJoinCodeSection');
  if (!wrap) return;
  if (joinCodeSection) joinCodeSection.classList.add('hidden');
  if (joinCodeWrap) joinCodeWrap.textContent = '';
  document.getElementById('copyTeacherJoinCodeStatus')?.classList.add('hidden');
  if (!FIREBASE_ENABLED) {
    wrap.innerHTML = '<p class="hint">Accounts are not set up, so cloud sync is off.</p>';
    btn.classList.add('hidden');
    return;
  }
  if (!currentSchoolId) {
    wrap.innerHTML = '<p class="hint">You are using guest mode — data stays on this device only.</p>';
    btn.classList.add('hidden');
    return;
  }
  const last = localStorage.getItem(LAST_SYNCED_KEY);
  const lastText = last ? new Date(Number(last)).toLocaleString() : 'never';
  const email = firebase.auth().currentUser ? (firebase.auth().currentUser.email || '') : (currentUserData && currentUserData.email || '');
  const modeText = navigator.onLine === false ? 'Offline mode' : offlineReconnectInProgress ? 'Checking account and school data' : offlineAuthenticatedMode ? 'Waiting to reconnect' : 'Cloud connected';
  wrap.innerHTML = `<p class="hint">Signed in as ${escapeHtml(email)} (${escapeHtml(currentRole)}). ${escapeHtml(modeText)}. Last synced: ${lastText}. Photos, signatures, and the school logo synchronize through Firebase Storage when online.</p>`;
  btn.classList.toggle('hidden', navigator.onLine === false || offlineAuthenticatedMode);
  if (joinCodeWrap && joinCodeSection) {
    if (currentRole === 'headteacher' && navigator.onLine !== false && !offlineAuthenticatedMode) {
      const schoolId = currentSchoolId;
      firebase.firestore().collection('schools').doc(currentSchoolId).get().then(doc => {
        if (currentSchoolId !== schoolId || currentRole !== 'headteacher' || navigator.onLine === false || offlineAuthenticatedMode) return;
        const code = doc.exists ? doc.data().joinCode : '';
        joinCodeWrap.innerHTML = code
          ? `<p class="hint">Your school's join code: <strong id="teacherJoinCodeValue">${escapeHtml(code)}</strong> — share this with your teachers so they can join.</p>`
          : '';
        joinCodeSection.classList.toggle('hidden', !code);
      });
    }
  }
}

document.getElementById('copyTeacherJoinCodeBtn')?.addEventListener('click', async () => {
  const code = document.getElementById('teacherJoinCodeValue')?.textContent.trim();
  const status = document.getElementById('copyTeacherJoinCodeStatus');
  if (!code || currentRole !== 'headteacher' || !currentSchoolId) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(code);
    } else {
      const area = document.createElement('textarea');
      area.value = code;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      try {
        area.select();
        if (!document.execCommand('copy')) throw new Error('Copy unavailable');
      } finally {
        area.remove();
      }
    }
    status.textContent = 'Code copied. Share it privately with teachers.';
  } catch (_) {
    status.textContent = 'Could not copy automatically. Select the code above and copy it manually.';
  }
  status.classList.remove('hidden');
});

document.getElementById('syncNowBtn').addEventListener('click', () => {
  if (!FIREBASE_ENABLED || !currentSchoolId) return;
  flushPendingCloudWrites().then(() => pullCloudData()).then(() => {
    renderCloudSyncStatus();
    renderClasses();
    renderStudents();
    renderSubjects();
    renderStaff();
    return syncImagesFromCloud({ force: false });
  }).then(result => {
    alert(`Sync complete.\n\nCloud images: ${result.total}\nLocal images ready: ${result.local}\nDownloaded: ${result.downloaded}\nMetadata repaired: ${result.repaired}\nFailed: ${result.failed}`);
  }).catch(err => alert('Sync failed: ' + err.message));
});

function showSessionRestoring() {
  document.documentElement.classList.add('sessionRestoring');
  document.documentElement.classList.remove('authing', 'publicLanding');
  const heading = document.getElementById('authHeading');
  if (heading) heading.textContent = 'Restoring your session…';
  const fields = document.getElementById('authFormFields');
  if (fields) fields.classList.add('hidden');
  const msg = document.getElementById('authSyncingMsg');
  if (msg) { msg.textContent = 'Please wait while SchoolHub restores your session.'; msg.classList.remove('hidden'); }
}
function hideSessionRestoring() { document.documentElement.classList.remove('sessionRestoring'); }
function showAuthGate() { window.closeSchoolHubDrawer?.({focus:false,save:false}); document.documentElement.classList.add('authing'); document.documentElement.classList.remove('sessionRestoring', 'publicLanding'); document.getElementById('schoolHubFloatingPill')?.remove(); }
function hideAuthGate() { document.documentElement.classList.remove('authing'); }
function showPublicLanding() {
  window.closeSchoolHubDrawer?.({focus:false,save:false});
  document.documentElement.classList.remove('sessionRestoring', 'authing');
  document.documentElement.classList.add('publicLanding');
  document.getElementById('schoolHubFloatingPill')?.remove();
}
function openPublicAuth(mode) {
  authMode = mode === 'signup' ? 'signup' : 'login';
  renderAuthForm();
  showAuthGate();
  document.getElementById('authEmail')?.focus();
}
document.querySelectorAll('[data-public-auth]').forEach(button => button.addEventListener('click', () => openPublicAuth(button.dataset.publicAuth)));
document.getElementById('authBackToLanding')?.addEventListener('click', () => {
  if (!window.firebase?.auth?.().currentUser) {
    showPublicLanding();
    document.getElementById('publicHeroHeading')?.focus();
  }
});
function showSchoolChoiceGate() { document.documentElement.classList.add('schoolChoice'); }
function hideSchoolChoiceGate() { document.documentElement.classList.remove('schoolChoice'); }
function showPendingGate(data) {
  const provisioned=data?.provisionedByHead===true;
  document.getElementById('pendingGateTitle').textContent=provisioned?'Finishing Teacher Account':'Waiting for Approval';
  document.getElementById('pendingGateDescription').textContent=provisioned?'Verify your email to activate the account your Head Teacher created. If verification is complete, check your status again. The Head Teacher can then assign your classes and subjects.':'Your request to join this school has been sent. Your Head Teacher needs to approve you and assign your classes before you can get in — check back after they have had a chance to do that.';
  document.getElementById('pendingCheckStatusBtn').textContent=provisioned?'Check Account Status':'Check Approval Status';
  document.documentElement.classList.add('pendingApproval');
}
function hidePendingGate() { document.documentElement.classList.remove('pendingApproval'); }
function restrictSchoolHubOwnerSession(message) {
  const uid=currentUid;clearVerifiedLocalSession(uid);sessionGeneration++;sessionReady=false;sessionDataReady=false;offlineAuthenticatedMode=false;currentStatus='disabled';hideSessionRestoring();hideSyncingMessage();hideAuthGate();hideSchoolChoiceGate();hidePendingGate();showDisabledGate();
  const hint=document.querySelector('#disabledGate .hint');if(hint)hint.textContent=message+' Saved work remains on this device. Use Check access again after reactivation.';
}
function showDisabledGate() { document.documentElement.classList.add('disabledAccess'); }
function hideDisabledGate() { document.documentElement.classList.remove('disabledAccess'); }

function showSyncingMessage() {
  document.getElementById('authFormFields').classList.add('hidden');
  document.getElementById('authSyncingMsg').classList.remove('hidden');
  document.getElementById('authHeading').textContent = 'Syncing…';
}
function hideSyncingMessage() {
  document.getElementById('authFormFields').classList.remove('hidden');
  document.getElementById('authSyncingMsg').classList.add('hidden');
}

function renderAuthForm() {
  updateGuestTrialUI();
  const login = authMode === 'login';
  document.getElementById('authHeading').textContent = login ? 'Welcome back' : 'Create an account';
  document.getElementById('authSubtitle').textContent = login ? 'Sign in to your school account.' : 'Start your SchoolHub journey. Join or register your school next.';
  document.getElementById('authSubmitBtn').textContent = login ? 'Sign in' : 'Create account';
  document.getElementById('authSwitchPrompt').textContent = login ? 'Don’t have an account?' : 'Already have an account?';
  document.getElementById('authToggleModeBtn').textContent = login ? 'Sign up' : 'Sign in';
  document.getElementById('authConfirmField').classList.toggle('hidden', login);
  document.getElementById('authForgotBtn').classList.toggle('hidden', !login);
  document.getElementById('authPassword').autocomplete = login ? 'current-password' : 'new-password';
  ['authPassword', 'authConfirmPassword'].forEach(id => { document.getElementById(id).type = 'password'; });
  document.getElementById('authConfirmPassword').value = '';
  ['authPasswordToggle', 'authConfirmToggle'].forEach(id => {
    const button = document.getElementById(id);
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', id === 'authPasswordToggle' ? 'Show password' : 'Show confirm password');
    button.classList.remove('showing');
  });
  document.getElementById('authError').classList.add('hidden');
}

function setAuthError(message) {
  const el = document.getElementById('authError');
  el.textContent = message;
  el.classList.remove('hidden');
}

function setSchoolChoiceError(message) {
  const el = document.getElementById('schoolChoiceError');
  el.textContent = message;
  el.classList.remove('hidden');
}

/* ---------- School registration / joining ---------- */
function generateJoinCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous look-alike characters
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code.slice(0, 3) + '-' + code.slice(3);
}

function generateUniqueJoinCode(triesLeft) {
  if (triesLeft === undefined) triesLeft = 5;
  const code = generateJoinCode();
  return firebase.firestore().collection('joinCodes').doc(code).get().then(doc => {
    if (!doc.exists) return code;
    if (triesLeft <= 0) throw new Error('Could not generate a unique join code — try again.');
    return generateUniqueJoinCode(triesLeft - 1);
  });
}

function cacheRegisteredSchoolSubjects(subjects) {
  if (!Array.isArray(subjects) || !subjects.length) return;
  const cloudIds = new Set(subjects.map(subject => subject.id));
  const cloudNames = new Set(subjects.map(subject => subjectNameKey(subject.name)));
  const grades = DB.get(KEYS.grades, {});
  const pendingIds = new Set(dirtyIdsFor(KEYS.subjects));
  const local = DB.get(KEYS.subjects, []);
  const pending = new Map(local.filter(subject => pendingIds.has(subject.id)).map(subject => [subject.id, subject]));
  // Replace unscored local copies of the same starters with their saved IDs.
  // Keep custom subjects and any scored copy available for deliberate recovery.
  const retained = local.filter(subject => !cloudIds.has(subject.id)
    && (pendingIds.has(subject.id) || !cloudNames.has(subjectNameKey(subject.name)) || subjectHasSavedScores(subject.id, grades)));
  DB.set(KEYS.subjects, subjects.map(subject => pending.get(subject.id) || subject).concat(retained), {skipCloudSync:true});
}

async function registerSchool(schoolName, address, email) {
  const authUser=firebase.auth().currentUser;
  if(!authUser||!currentUid||authUser.uid!==currentUid)throw new Error('Sign in before creating a school.');
  const token=sessionGeneration,uidAtStart=currentUid;
  const requestKey='arc_school_registration_v1_'+JSON.stringify([uidAtStart,schoolName,address,email]);
  let requestId=localStorage.getItem(requestKey);
  if(!requestId){requestId=uid();localStorage.setItem(requestKey,requestId);}
  await authUser.getIdToken(true);
  if(token!==sessionGeneration||currentUid!==uidAtStart)throw new Error('Account changed during registration.');
  const result=await safetyCall('registerSchoolSafe',{schoolName,address,email,requestId});
  if(token!==sessionGeneration||currentUid!==uidAtStart)throw new Error('Account changed during registration. Sign in again to review the school.');
  migrateDataIntoSchool(result.schoolId);
  currentSchoolId=result.schoolId;currentRole='headteacher';currentStatus='active';
  currentAssignedClassIds=[];currentAssignedSubjectIds=[];
  cacheRegisteredSchoolSubjects(result.subjects);
  currentUserData=result.userData;
  saveVerifiedLocalSession(authUser,result.userData);
  offlineAuthenticatedMode=false;sessionReady=true;sessionDataReady=true;
  updateOfflineModeBanner();
  return result.joinCode;
}

function joinSchoolWithCode(code) {
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) return Promise.reject(new Error('Enter a join code.'));
  return safetyCall('joinSchoolWithCodeSafe', { code: cleanCode }).then(result => {
    currentSchoolId = null; // stays null until a Head Teacher approves — no data namespace touched yet
    currentRole = 'teacher';
    currentStatus = 'pending';
    return result;
  });
}

/* ---------- Manage Teachers (Head Teacher only) ---------- */
// Teacher accounts and Staff records are intentionally separate collections,
// but every approved teacher must now have a linked Staff record.
//
// users/{uid}
//   = authentication, school membership, status and class/subject access
//
// schools/{schoolId}/staff/{staffId}
//   = personnel/report-card information, including rank, staff number and signature
//
// The relationship is stored in both directions:
//   users/{uid}.staffId -> staff/{staffId}
//   staff/{staffId}.userUid -> users/{uid}

function fetchSchoolMembers() {
  return Promise.all([firebase.firestore().collection('users').where('schoolId','==',currentSchoolId).get(),schoolRef().collection('teacherLinks').get()]).then(([snap,links])=>{
    const remembered=new Map(links.docs.map(d=>[d.id,d.data().staffId]));
    return snap.docs.map(doc=>({uid:doc.id,...doc.data(),previousStaffId:remembered.get(doc.id)||''}));
  });
}

function getStaffForUserUid(userUid) {
  if (!userUid) return null;
  const staff = DB.get(KEYS.staff, []);
  return staff.find(s => s.userUid === userUid) || null;
}

function getStaffById(staffId) {
  if (!staffId) return null;
  return DB.get(KEYS.staff, []).find(s => s.id === staffId) || null;
}

function staffNameFromMember(member) {
  const email = String(member && member.email || '').trim();
  if (!email) return '';
  const localPart = email.split('@')[0] || '';
  return localPart.replace(/[._-]+/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase()).trim();
}

function teacherStaffCandidate(member) {
 const staff=DB.get(KEYS.staff,[]),email=String(member.email||'').trim().toLowerCase();
 const linked=staff.find(x=>x.id===member.staffId||x.userUid===member.uid||x.id===member.previousStaffId);
 if(linked&&isTeacherAccountStaffRole(linked.role))return linked;
 const matches=staff.filter(x=>isTeacherAccountStaffRole(x.role)&&email&&String(x.email||'').trim().toLowerCase()===email&&!x.userUid);
 return matches.length===1?matches[0]:null;
}
function unlinkTeacherStaff(member) {return safetyCall('manageTeacherLifecycle',{action:'unlink',teacherUid:member.uid});}

// Approval depends on cloud-visible assignments and Staff records, not just local edits.
async function prepareTeacherApproval(assignedClassIds, assignedSubjectIds, selectedStaffId) {
  const token = sessionGeneration, user = currentUid, school = currentSchoolId;
  const assertSession = () => {
    if (!isCurrentSession(token, user, school) || !isHeadTeacher()) throw new Error('Your school session changed. Reopen Manage Teachers.');
    if (offlineAuthenticatedMode || cloudHydrationInProgress || !sessionDataReady || navigator.onLine === false) throw new Error('Connect to the internet and finish loading school records before approving a teacher.');
  };
  assertSession();
  const dependencies = [
    ['classes', assignedClassIds], ['subjects', assignedSubjectIds],
    ['staff', selectedStaffId ? [selectedStaffId] : []]
  ];
  for (const [field, ids] of dependencies) {
    const key = KEYS[field];
    // A running upload can be older than the currently selected edit. Recheck its queue.
    for (let attempt = 0; attempt < 3 && dirtyIdsFor(key).length; attempt++) {
      try { await pushFieldToCloud(syncableFields().find(item => item.field === field)); }
      catch (error) { throw new Error('Could not sync ' + field + ' before teacher approval: ' + error.message); }
      assertSession();
    }
    if (dirtyIdsFor(key).length) throw new Error('Changes to ' + field + ' are still pending. Finish syncing them, then approve the teacher.');
    const rows = DB.get(key, []);
    if (ids.some(id => !rows.some(row => row.id === id))) throw new Error('A selected ' + field + ' record changed. Reopen Manage Teachers and select it again.');
  }
  const localSubjects = DB.get(KEYS.subjects, []).filter(row => assignedSubjectIds.includes(row.id)).map(row => ({id:row.id,name:row.name,order:row.order}));
  const before = JSON.stringify(localSubjects);
  const savedSubjects = assignedSubjectIds.length ? await schoolRef().collection('subjects').get({source:'server'}) : null;
  assertSession();
  if (before !== JSON.stringify(DB.get(KEYS.subjects, []).filter(row => assignedSubjectIds.includes(row.id)).map(row => ({id:row.id,name:row.name,order:row.order})))) throw new Error('Subjects changed during approval. Reopen Manage Teachers to review them.');
  const savedIds = new Set(savedSubjects ? savedSubjects.docs.map(doc => doc.id) : []);
  const missing = localSubjects.filter(row => !savedIds.has(row.id));
  if (missing.length && !confirm('These selected subjects are only on this device:\n\n' + missing.map(row => row.name).join('\n') + '\n\nSave them to this school and approve the teacher? Existing subjects with the same name will be reused.')) throw new Error('Approval cancelled. No teacher access was changed.');
  assertSession();
  return {expectedSchoolId:school,localSubjects:missing,confirmLocalSubjects:missing.length>0};
}

let editingManageTeacherUid = null;

function isTeacherAccountStaffRole(role) {
  return ['teacher', 'headteacher', 'assistantheadteacher'].includes(
    String(role || '').toLowerCase().replace(/\s+/g, '')
  );
}

function clearCreatedTeacherCredentials(){
  const output=document.getElementById('createdTeacherCredentials');
  if(output)output.classList.add('hidden');
  const password=document.getElementById('createdTeacherPassword');
  if(password)password.value='';
  const email=document.getElementById('createdTeacherEmail');
  if(email)email.textContent='';
}

async function prepareStaffForTeacherProvision(staffId){
  const token=sessionGeneration,uid=currentUid,school=currentSchoolId;
  const ready=()=>isCurrentSession(token,uid,school)&&isHeadTeacher()&&sessionDataReady&&!cloudHydrationInProgress&&navigator.onLine!==false&&!offlineAuthenticatedMode;
  if(!ready())throw Error('Connect and finish loading school records before creating a teacher login.');
  const local=DB.get(KEYS.staff,[]).find(record=>record.id===staffId);
  if(!local||local.userUid)throw Error('Select an unlinked Staff record.');
  if(!isTeacherAccountStaffRole(local.role))throw Error('Choose a Teacher, Head Teacher or Assistant Head Teacher Staff record.');
  const staffField=syncableFields().find(field=>field.field==='staff');
  if(dirtyIdsFor(KEYS.staff).includes(staffId))await pushFieldToCloud(staffField);
  if(!ready()||dirtyIdsFor(KEYS.staff).includes(staffId))throw Error('This Staff record is still waiting to sync. Finish syncing it, then retry.');
  const saved=await schoolRef().collection('staff').doc(staffId).get({source:'server'});
  if(!ready()||!saved.exists||String(saved.data().email||'').trim().toLowerCase()!==String(local.email||'').trim().toLowerCase()||!isTeacherAccountStaffRole(saved.data().role))throw Error('The saved Staff email or teaching role changed. Refresh Staff and try again.');
  return school;
}

document.getElementById('createTeacherAccountForm')?.addEventListener('submit',async event=>{
  event.preventDefault();
  const form=event.currentTarget,button=form.querySelector('[type="submit"]'),status=document.getElementById('createTeacherAccountStatus');
  const staffId=document.getElementById('createTeacherStaffSelect').value;
  if(!staffId||button.disabled)return;
  clearCreatedTeacherCredentials();
  button.disabled=true;status.textContent='Creating teacher login…';
  const token=sessionGeneration,uid=currentUid,school=currentSchoolId;
  try{
    const preparedSchool=await prepareStaffForTeacherProvision(staffId);
    if(!isCurrentSession(token,uid,school)||!isHeadTeacher())throw Error('Your school session changed. Reopen Manage Teachers.');
    const created=await safetyCall('provisionTeacherAccount',{staffId,expectedSchoolId:preparedSchool});
    if(!isCurrentSession(token,uid,school)||!isHeadTeacher())return;
    document.getElementById('createdTeacherEmail').textContent=created.email;
    document.getElementById('createdTeacherPassword').value=created.temporaryPassword;
    document.getElementById('createdTeacherCredentials').classList.remove('hidden');
    status.textContent='Teacher login created. Give the password privately. After the teacher verifies their email, assign classes and subjects below.';
    try{await pullCloudData();await renderManageTeachers();renderStaff();}
    catch(error){status.textContent='Login created, but the teacher list could not refresh. Keep the password shown here and reopen Manage Teachers later: '+error.message;}
  }catch(error){if(isCurrentSession(token,uid,school))status.textContent='Could not create teacher login: '+(error.message||error);}
  finally{button.disabled=false;}
});
document.getElementById('copyCreatedTeacherPassword')?.addEventListener('click',async()=>{
  const input=document.getElementById('createdTeacherPassword'),status=document.getElementById('createTeacherAccountStatus');
  if(!input?.value)return;
  try{await navigator.clipboard.writeText(input.value);status.textContent='Password copied. Give it privately to the teacher.';}
  catch(_){input.select();status.textContent='Select and copy the password shown above.';}
});
document.getElementById('closeCreatedTeacherCredentials')?.addEventListener('click',clearCreatedTeacherCredentials);

function renderManageTeachers(options={}) {
  const list = document.getElementById('manageTeachersList');
  if (!isHeadTeacher()) {
    list.innerHTML = '<li class="empty">Only the Head Teacher can manage teachers.</li>';
    return;
  }
  if(!options.canRefresh)list.innerHTML = '<li class="empty">Loading…</li>';
  const classes = DB.get(KEYS.classes, []);
  const subjects = DB.get(KEYS.subjects, []);
  const staff = DB.get(KEYS.staff, []);
  const staffSelect=document.getElementById('createTeacherStaffSelect');
  if(staffSelect){
    const previous=staffSelect.value;
    staffSelect.innerHTML='<option value="">Select a Staff member</option>'+staff.filter(record=>isTeacherAccountStaffRole(record.role)).map(record=>{
      const email=String(record.email||'').trim();
      const valid=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
      const ownerEmail=String(currentUserData?.email||'').trim().toLowerCase();
      const hasAccount=Boolean(record.userUid)||record.id===currentUserData?.staffId||Boolean(ownerEmail&&email.toLowerCase()===ownerEmail);
      return `<option value="${escapeHtml(record.id)}" ${valid&&!hasAccount?'':'disabled'}>${escapeHtml(record.name||'Unnamed Staff')} (${escapeHtml(record.role)}) · ${hasAccount?'already has an account':valid?escapeHtml(email):'add an email in Staff first'}</option>`;
    }).join('');
    if([...staffSelect.options].some(option=>option.value===previous&&!option.disabled))staffSelect.value=previous;
  }

  return fetchSchoolMembers().then(members => {
    if(options.canRefresh&&!options.canRefresh())return;
    members.sort((a, b) => {
      if (a.role === 'headteacher' && b.role !== 'headteacher') return -1;
      if (a.role !== 'headteacher' && b.role === 'headteacher') return 1;
      return (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1);
    });

    list.innerHTML = '';
    const teachers = members.filter(m => m.role === 'teacher');
    const identityEmailCounts = new Map();
    members
      .filter(m => ['teacher','headteacher'].includes(m.role) && ['pending','active','disabled'].includes(m.status))
      .forEach(m => {
        const key = String(m.email || '').normalize('NFKC').trim().toLowerCase();
        if (key) identityEmailCounts.set(key, (identityEmailCounts.get(key) || 0) + 1);
      });
    if (!teachers.length) {
      list.innerHTML = '<li class="empty">No teachers have joined your school yet.</li>';
      return;
    }

    teachers.forEach(m => {
      const li = document.createElement('li');
      const assignedClasses = Array.isArray(m.assignedClassIds) ? m.assignedClassIds : [];
      const assignedSubjects = Array.isArray(m.assignedSubjectIds) ? m.assignedSubjectIds : [];
      const formClasses = Array.isArray(m.formClassIds) ? m.formClassIds : [];
      const linkedStaff = m.staffId ? getStaffById(m.staffId) : getStaffForUserUid(m.uid);
      const suggestedStaff = linkedStaff || teacherStaffCandidate(m);
      const statusText = m.status === 'pending' ? (m.provisionedByHead?' · Awaiting email verification':' · Pending approval') : m.status === 'disabled' ? ' · Disabled' : ' · Active';
      const displayEmail = String(m.email || '').trim();
      const identityEmailKey = displayEmail.normalize('NFKC').toLowerCase();
      const duplicateIdentity = !!identityEmailKey && (identityEmailCounts.get(identityEmailKey) || 0) > 1;
      const displayName = String(m.displayName || '').trim();
      const accountLabel = displayName && displayEmail
        ? `${displayName} · ${displayEmail}`
        : (displayEmail || displayName || m.uid);
      const suggestedName = suggestedStaff ? suggestedStaff.name : (displayName || staffNameFromMember(m));
      const isExpanded = (m.status === 'pending'&&!m.provisionedByHead) || editingManageTeacherUid === m.uid;

      const classChecks = classes.map(c =>
        `<label class="checkbox-row"><input type="checkbox" class="assign-class-cb" value="${escapeHtml(c.id)}" ${assignedClasses.indexOf(c.id) !== -1 ? 'checked' : ''}> ${escapeHtml(c.name)}</label>`
      ).join('') || '<p class="hint">Create classes first.</p>';

      const formChecks=classes.map(c=>`<label class="checkbox-row"><input type="checkbox" class="assign-form-cb" value="${escapeHtml(c.id)}" ${formClasses.includes(c.id)?'checked':''}> ${escapeHtml(c.name)}</label>`).join('');
      const subjectChecks = subjects.map(sub =>
        `<label class="checkbox-row"><input type="checkbox" class="assign-subject-cb" value="${escapeHtml(sub.id)}" ${assignedSubjects.indexOf(sub.id) !== -1 ? 'checked' : ''}> ${escapeHtml(sub.name)}</label>`
      ).join('') || '<p class="hint">Create subjects first.</p>';

      const staffOptions = ['<option value="">— Create new Staff record —</option>']
        .concat(staff.filter(s=>isTeacherAccountStaffRole(s.role)&&(!s.userUid||s.userUid===m.uid)).map(s => `<option value="${escapeHtml(s.id)}" ${suggestedStaff && suggestedStaff.id === s.id ? 'selected' : ''}>${escapeHtml(s.name || 'Unnamed Staff')}${s.role ? ' (' + escapeHtml(s.role) + ')' : ''}</option>`))
        .join('');

      const actionLabel = m.status === 'pending' ? 'Approve & Save' : 'Update Teacher';
      const disableButton = m.status === 'disabled'
        ? `<button class="edit-student reactivate-teacher-btn" data-uid="${m.uid}">Reactivate</button>`
        : `<button class="del-student disable-teacher-btn" data-uid="${m.uid}">Disable</button>`;

      if (isExpanded) {
        li.innerHTML = `<div class="edit-row teacher-edit-panel">
          <strong>${escapeHtml(accountLabel)}</strong>
          <div class="meta">Teacher${statusText}${linkedStaff ? ' · Staff: ' + escapeHtml(linkedStaff.name) : ' · No Staff record linked'}</div>
          <div class="meta">Account UID: ${escapeHtml(m.uid)}</div>
          ${m.provisionedByHead&&m.status==='pending'?'<p class="hint">The teacher must sign in and verify their email. Their account will activate automatically; then reopen this page to assign classes and subjects.</p>':''}
          ${duplicateIdentity ? `<p class="hint"><strong>Duplicate email warning:</strong> Another account in this school already uses ${escapeHtml(displayEmail)}. Keep only one active account. Remove or reject the duplicate before approving/reactivating.</p>` : ''}
          <label>Staff name
            <input type="text" class="teacher-staff-name" value="${escapeHtml(suggestedName)}" placeholder="Full name for Staff record">
          </label>
          <label>Staff record
            <select class="teacher-staff-select">${staffOptions}</select>
          </label>
          ${linkedStaff&&!isTeacherAccountStaffRole(linkedStaff.role)?'<p class="hint"><strong>Staff role needs review:</strong> This teacher account is linked to a non-teaching Staff record. If this person teaches, correct their role in Staff first. Otherwise, use Unlink Staff before selecting a teaching Staff record.</p>':''}
          <p class="hint">${suggestedStaff&&!linkedStaff?'Relink existing Staff is recommended: a previous link or exact email match was found. ':''}An approved teacher must have one linked Staff record. The Staff record stores the person's personnel details and report-card signature. The teacher account stores access and assignments.</p>
          <strong>Classes</strong>
          <div class="teacher-assignment-list">${classChecks}</div>
          <strong>Subjects</strong>
          <div class="teacher-assignment-list">${subjectChecks}</div><fieldset><legend>Class / Form teacher responsibilities</legend><p class="hint">Select classes whose complete reports and class remarks this teacher manages. Also tick these classes under class access. Score editing stays limited to teaching subjects.</p><div class="teacher-assignment-list">${formChecks}</div></fieldset>
          <fieldset><legend>Fee collection</legend><label class="checkbox-row"><input type="checkbox" class="teacher-fee-collector" ${m.canCollectFees===true?'checked':''}> Allow this account to receive school fee payments and view confirmed receipts</label><p class="hint">Suitable for an Assistant Head or cashier. Fee setup, discounts, voids, daily close and cleanup stay with the Head Teacher.</p></fieldset>
          <fieldset><legend>Staff attendance</legend><label class="checkbox-row"><input type="checkbox" class="teacher-staff-attendance" ${m.canMarkStaffAttendance===true?'checked':''}> Allow this Assistant Head Teacher to mark teacher and Support Staff attendance</label><p class="hint">Choose a linked Assistant Head Teacher Staff record. The Head Teacher keeps review access.</p></fieldset>
          <div class="edit-actions">
            <button class="save-btn save-teacher-assignment" data-uid="${m.uid}" ${m.provisionedByHead&&m.status==='pending'?'disabled':''}>${actionLabel}</button>
            ${m.status !== 'pending' ? '<button class="cancel-btn cancel-teacher-edit" data-uid="' + m.uid + '" data-dismiss-ui>Cancel</button>' : ''}
            ${linkedStaff ? '<button class="cancel-btn unlink-teacher-staff" data-uid="' + m.uid + '">Unlink Staff</button>' : ''}
            ${m.status === 'pending' ? '<button class="cancel-btn reject-teacher-btn" data-uid="' + m.uid + '">Reject</button>' : disableButton + `<button class="remove-teacher-btn" data-uid="${m.uid}">Remove</button>`}
          </div>
        </div>`;
      } else {
        const classCount = assignedClasses.length;
        const subjectCount = assignedSubjects.length;
        li.innerHTML = `<div class="teacher-collapsed-row">
          <div class="teacher-summary-main">
            <strong>${escapeHtml(accountLabel)}</strong>
            <div class="meta">Teacher${statusText}${linkedStaff ? ' · Staff: ' + escapeHtml(linkedStaff.name) : ' · No Staff record linked'}</div>
            <div class="meta">Account UID: ${escapeHtml(m.uid)}</div>
            ${duplicateIdentity ? `<div class="hint"><strong>Duplicate email warning:</strong> Another account in this school already uses ${escapeHtml(displayEmail)}.</div>` : ''}
            <div class="teacher-assignment-summary">${classCount} class${classCount === 1 ? '' : 'es'} · ${subjectCount} subject${subjectCount === 1 ? '' : 's'} · ${formClasses.length} form class(es)${m.canCollectFees===true?' · Fee collection':''}${m.canMarkStaffAttendance===true?' · Staff attendance':''}</div>
          </div>
          <div class="teacher-summary-actions">
            ${rowActionIcon('edit', 'edit-teacher-btn', 'data-uid', m.uid, 'teacher account')}
            ${m.status === 'disabled' ? rowActionIcon('reactivate', 'edit-student reactivate-teacher-btn', 'data-uid', m.uid, 'teacher account') : rowActionIcon('disable', 'del-student disable-teacher-btn', 'data-uid', m.uid, 'teacher account')}
            ${m.status !== 'pending' ? rowActionIcon('remove', 'remove-teacher-btn', 'data-uid', m.uid, 'teacher from school') : ''}
          </div>
        </div>`;
      }
      list.appendChild(li);
    });

    list.querySelectorAll('.edit-teacher-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        editingManageTeacherUid = btn.dataset.uid;
        renderManageTeachers();
      });
    });

    list.querySelectorAll('.cancel-teacher-edit').forEach(btn => {
      btn.addEventListener('click', () => {
        editingManageTeacherUid = null;
        renderManageTeachers();
      });
    });

    list.querySelectorAll('.teacher-staff-select').forEach(sel => {
      sel.addEventListener('change', () => {
        const li = sel.closest('li');
        const nameInput = li.querySelector('.teacher-staff-name');
        if (sel.value) {
          const selected = staff.find(s => s.id === sel.value);
          if (selected && selected.name) nameInput.value = selected.name;
        }
      });
    });

    list.querySelectorAll('.save-teacher-assignment').forEach(btn => {
      btn.addEventListener('click', () => {
        const li = btn.closest('li');
        const member = teachers.find(t => t.uid === btn.dataset.uid);
        if (!member) return;
        const memberEmailKey = String(member.email || '').normalize('NFKC').trim().toLowerCase();
        const duplicateAccount = !!memberEmailKey && members.some(t =>
          t.uid !== member.uid &&
          ['teacher','headteacher'].includes(t.role) &&
          ['pending','active','disabled'].includes(t.status) &&
          String(t.email || '').normalize('NFKC').trim().toLowerCase() === memberEmailKey
        );
        if (member.status === 'pending' && duplicateAccount) {
          alert('Cannot approve this account because another school account already uses the same email. Keep the correct account and reject or remove the duplicate first.');
          return;
        }
        const assignedClassIds = Array.from(li.querySelectorAll('.assign-class-cb:checked')).map(cb => cb.value);
        const assignedSubjectIds = Array.from(li.querySelectorAll('.assign-subject-cb:checked')).map(cb => cb.value);
        const formClassIds = Array.from(li.querySelectorAll('.assign-form-cb:checked')).map(cb=>cb.value);
        const canCollectFees=li.querySelector('.teacher-fee-collector')?.checked===true;
        const canMarkStaffAttendance=li.querySelector('.teacher-staff-attendance')?.checked===true;
        if(formClassIds.some(id=>!assignedClassIds.includes(id))){alert('Also select each form teacher class under class access.');return;}
        const staffSelect = li.querySelector('.teacher-staff-select');
        const staffName = li.querySelector('.teacher-staff-name').value.trim();
        const selectedStaffId = staffSelect.value;

        if (linkedStaff && !isTeacherAccountStaffRole(linkedStaff.role)) {
          alert('This account is linked to a non-teaching Staff record. Correct its role in Staff if this person teaches, or unlink it before saving teacher assignments.');
          return;
        }
        if (selectedStaffId && !isTeacherAccountStaffRole(staff.find(s => s.id === selectedStaffId)?.role)) {
          alert('Choose a Teacher, Head Teacher or Assistant Head Teacher Staff record.');
          return;
        }

        if (!assignedClassIds.length && !canCollectFees && !canMarkStaffAttendance) {
          alert('Assign at least one class or allow fee collection or staff attendance before approving this account.');
          return;
        }
        if (!selectedStaffId && !staffName) {
          alert('Enter the teacher\'s full name for the Staff record, or select an existing Staff record.');
          return;
        }
        if (canMarkStaffAttendance && staff.find(s => s.id === selectedStaffId)?.role !== 'Assistant Head Teacher') {
          alert('Link an Assistant Head Teacher Staff record to grant staff attendance access.');
          return;
        }

        const normalName=value=>String(value||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ');
        const similar=!selectedStaffId&&staff.some(x=>normalName(x.name)===normalName(staffName));
        if(similar&&!confirm('A Staff record has this name. Select the existing record if it is the same person. Create a record for a different person with this name?'))return;
        btn.disabled=true;
        let teacherSaved = false;
        prepareTeacherApproval(assignedClassIds,assignedSubjectIds,selectedStaffId).then(prepared => safetyCall('manageTeacherLifecycle',{action:'save',teacherUid:member.uid,staffId:selectedStaffId,name:staffName,assignedClassIds,assignedSubjectIds,formClassIds,canCollectFees,canMarkStaffAttendance,confirmSimilarName:similar,...prepared})).then(() => {
          teacherSaved = true;
          return Promise.resolve();
        }).then(() => {
          editingManageTeacherUid = null;
          auditAction('update', 'teacher', member.uid, `Updated teacher access and assignments: ${member.email || member.uid}`);
          return pullCloudData();
        }).then(() => {
          renderManageTeachers();
          renderStaff();
          renderClasses();
        }).catch(err => alert((teacherSaved ? 'Teacher access was saved, but the refreshed school records could not load. Reopen Manage Teachers to check the saved result: ' : 'Could not save teacher and Staff relationship: ') + err.message)).finally(()=>btn.disabled=false);
      });
    });

    list.querySelectorAll('.unlink-teacher-staff').forEach(btn => {
      btn.addEventListener('click', () => {
        const member = teachers.find(t => t.uid === btn.dataset.uid);
        if (!member) return;
        if (!confirm('Unlink this teacher from the Staff record? The Staff record will remain in the school.')) return;
        unlinkTeacherStaff(member).then(() => pullCloudData()).then(() => {
          renderManageTeachers();
          renderStaff();
          renderClasses();
        }).catch(err => alert('Could not unlink Staff: ' + err.message));
      });
    });

    list.querySelectorAll('.reject-teacher-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!confirm('Reject this request? The teacher will need to join again with a school code.')) return;
        safetyCall('manageTeacherLifecycle',{action:'reject',teacherUid:btn.dataset.uid})
          .then(() => pullCloudData()).then(() => renderManageTeachers())
          .catch(err => alert('Could not reject: ' + err.message));
      });
    });

    list.querySelectorAll('.remove-teacher-btn').forEach(btn=>btn.addEventListener('click',async()=>{
      if(!confirm('Remove this teacher from the school? Their access and assignments will be removed. Staff details and historical school records will be kept. They must use the school code to rejoin.'))return;
      btn.disabled=true;
      try{await safetyCall('manageTeacherLifecycle',{action:'remove',teacherUid:btn.dataset.uid});await pullCloudData();renderManageTeachers();renderStaff();}
      catch(e){alert('Could not remove teacher: '+e.message);btn.disabled=false;}
    }));

    list.querySelectorAll('.disable-teacher-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!confirm('Disable this teacher? Their Staff record and school data will remain safe, but account access will be blocked.')) return;
        safetyCall('manageTeacherLifecycle',{action:'disable',teacherUid:btn.dataset.uid})
          .then(() => { auditAction('disable', 'teacher', btn.dataset.uid, `Disabled teacher: ${btn.dataset.uid}`); return renderManageTeachers(); })
          .catch(err => alert('Could not disable teacher: ' + err.message));
      });
    });

    list.querySelectorAll('.reactivate-teacher-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        safetyCall('manageTeacherLifecycle',{action:'reactivate',teacherUid:btn.dataset.uid})
          .then(() => renderManageTeachers())
          .catch(err => alert('Could not reactivate: ' + err.message));
      });
    });
  }).catch(err => {
    list.innerHTML = `<li class="empty">Could not load teachers: ${escapeHtml(err.message)}</li>`;
  });
}

/* ---------- Notifications / Communication v1 ---------- */
const SCHOOLHUB_BROWSER_NOTIFICATIONS_KEY = 'schoolhub_browser_notifications_v1';
let notificationUnsubscribe = null;
let notificationItems = [];
let notificationListenerUid = '';
let notificationListenerStarted = false;
let notificationListenerGeneration = 0;
let notificationLoadError = '';
let notificationOpenFromLink = new URLSearchParams(window.location.search).get('notifications') === '1';

function notificationCollection(uid = currentUid) {
  if (!uid || !FIREBASE_ENABLED) return null;
  return firebase.firestore().collection('users').doc(uid).collection('notifications');
}

function notificationDate(value) {
  try {
    if (value && typeof value.toDate === 'function') return value.toDate();
    if (value instanceof Date) return value;
    if (value) return new Date(value);
  } catch (_) {}
  return null;
}

function notificationTimeText(value) {
  const date = notificationDate(value);
  if (!date || Number.isNaN(date.getTime())) return 'Just now';
  return date.toLocaleString();
}

const NOTIFICATION_TAP_SESSION_KEY = 'schoolhub_notification_route_v2';
const notificationTapQuery = new URLSearchParams(window.location.search);
function loadPendingNotificationRoute() {
  if (notificationTapQuery.get('notificationUid')) return {uid:notificationTapQuery.get('notificationUid'),tapId:notificationTapQuery.get('notificationTap') || '',at:Date.now()};
  try { const tap=JSON.parse(sessionStorage.getItem(NOTIFICATION_TAP_SESSION_KEY));return tap && Date.now()-tap.at<5*60*1000 ? tap : null; } catch (_) { return null; }
}
let pendingNotificationTap = loadPendingNotificationRoute(), lastNotificationTapId = null, notificationTapFramePending = false;
if (pendingNotificationTap) notificationOpenFromLink = true;
function retainPendingNotificationRoute() {
  try { if(pendingNotificationTap)sessionStorage.setItem(NOTIFICATION_TAP_SESSION_KEY,JSON.stringify(pendingNotificationTap));else sessionStorage.removeItem(NOTIFICATION_TAP_SESSION_KEY); } catch (_) {}
}
function requestPendingNotificationTap() {
  if (!currentUid || !sessionReady || !sessionDataReady || currentStatus !== 'active') return;
  const worker = navigator.serviceWorker?.controller || schoolHubServiceWorkerRegistration?.active;
  worker?.postMessage({type:'CHECK_NOTIFICATION_TAP', uid:currentUid});
}
function queueNotificationTap(data) {
  if (data?.tapId && data.tapId === lastNotificationTapId) return;
  pendingNotificationTap = {uid:data?.uid || '', tapId:data?.tapId || '',at:data?.at || Date.now()};
  retainPendingNotificationRoute();
  notificationOpenFromLink = true;
  flushNotificationTap();
}
function clearNotificationRoute() {
  const tap=pendingNotificationTap,worker=navigator.serviceWorker?.controller || schoolHubServiceWorkerRegistration?.active;
  if(tap?.tapId && currentUid && (!tap.uid || tap.uid===currentUid))worker?.postMessage({type:'ACK_NOTIFICATION_TAP',tapId:tap.tapId,uid:currentUid});
  pendingNotificationTap=null;notificationOpenFromLink=false;retainPendingNotificationRoute();
}
function preserveNotificationRoute() {
  if (pendingNotificationTap) {notificationOpenFromLink=true;lastNotificationTapId=null;retainPendingNotificationRoute();}
}
function flushNotificationTap() {
  if (!notificationOpenFromLink || !currentUid || !sessionReady || !sessionDataReady || currentStatus !== 'active') return;
  if (['authing','sessionRestoring','locked'].some(name=>document.documentElement.classList.contains(name))) return;
  if (!pendingNotificationTap) {pendingNotificationTap={uid:currentUid,tapId:'',at:Date.now()};retainPendingNotificationRoute();}
  const tap=pendingNotificationTap;
  if(tap && (Date.now()-tap.at>5*60*1000 || tap.uid && tap.uid!==currentUid)){clearNotificationRoute();return;}
  showNotificationCenter();
  if(notificationTapFramePending)return;
  notificationTapFramePending=true;
  const token=sessionGeneration,uidAtOpen=currentUid;
  requestAnimationFrame(()=>requestAnimationFrame(()=>{
    notificationTapFramePending=false;
    if(token!==sessionGeneration || uidAtOpen!==currentUid || !sessionReady || !sessionDataReady || currentStatus!=='active')return;
    if(pendingNotificationTap!==tap){flushNotificationTap();return;}
    const dialog=document.getElementById('notificationCenterDialog');
    if(!dialog || dialog.classList.contains('hidden') || ['authing','sessionRestoring','locked'].some(name=>document.documentElement.classList.contains(name)))return;
    notificationOpenFromLink=false;
    // Retain this window's route until an explicit close: startup may rebuild
    // the page after the first paint. Only acknowledge an actually shown dialog.
    if(tap?.tapId){lastNotificationTapId=tap.tapId;const worker=navigator.serviceWorker?.controller || schoolHubServiceWorkerRegistration?.active;worker?.postMessage({type:'ACK_NOTIFICATION_TAP',tapId:tap.tapId,uid:currentUid});}
    const url=new URL(window.location.href);['notifications','notificationUid','notificationTap'].forEach(key=>url.searchParams.delete(key));
    window.history.replaceState(window.history.state,'',url);
  }));
}
async function readStartupNotificationTap(uid) {
  const worker=navigator.serviceWorker?.controller || schoolHubServiceWorkerRegistration?.active;
  if(!worker || typeof MessageChannel==='undefined')return null;
  return new Promise(resolve=>{
    const channel=new MessageChannel();let timer;
    const finish=tap=>{clearTimeout(timer);channel.port1.close();channel.port2.close();resolve(tap);};
    channel.port1.onmessage=event=>{if(event.data?.type==='SCHOOLHUB_NOTIFICATION_TAP')finish(event.data.tap || null);};
    timer=setTimeout(()=>finish(null),400);
    try{worker.postMessage({type:'CHECK_NOTIFICATION_TAP',uid},[channel.port2]);}catch(_){finish(null);}
  });
}
let schoolStartupReveal = null;
function revealSchoolStartup() {
  if(!currentUid || currentStatus!=='active' || !sessionReady || !sessionDataReady)return Promise.resolve(false);
  if(!document.documentElement.classList.contains('sessionRestoring')){flushNotificationTap();return Promise.resolve(false);}
  const token=sessionGeneration,uidAtStart=currentUid,schoolAtStart=currentSchoolId;
  const key=JSON.stringify([token,uidAtStart,schoolAtStart]);
  if(schoolStartupReveal?.key===key)return schoolStartupReveal.promise;
  const promise=(async()=>{
    const tap=notificationOpenFromLink ? null : await readStartupNotificationTap(uidAtStart);
    if(!isCurrentSession(token,uidAtStart,schoolAtStart) || !sessionReady || !sessionDataReady || currentStatus!=='active')return false;
    if(tap)queueNotificationTap(tap);
    // The restored page was rendered behind the gate. Reveal it and the
    // notification destination in the same task, without a Home flash.
    hideSessionRestoring();
    flushNotificationTap();
    return true;
  })().finally(()=>{if(schoolStartupReveal?.key===key)schoolStartupReveal=null;});
  schoolStartupReveal={key,promise};return promise;
}

async function readControllingWorkerCacheVersion(registration) {
  const worker=navigator.serviceWorker?.controller || registration?.active;
  if(!worker || typeof MessageChannel==='undefined')return 'unavailable';
  return new Promise(resolve=>{
    const channel=new MessageChannel();let timer;
    const finish=value=>{clearTimeout(timer);channel.port1.close();channel.port2.close();resolve(value);};
    channel.port1.onmessage=event=>{if(event.data?.type==='SCHOOLHUB_WORKER_VERSION')finish(String(event.data.cacheName || 'unavailable'));};
    timer=setTimeout(()=>finish('unavailable'),2000);
    try{worker.postMessage({type:'GET_WORKER_VERSION'},[channel.port2]);}catch(_){finish('unavailable');}
  });
}

async function readSchoolHubShellStatus(registration) {
  const worker=navigator.serviceWorker?.controller || registration?.active;
  if(!worker || typeof MessageChannel==='undefined')return null;
  return new Promise(resolve=>{
    const channel=new MessageChannel();let timer;
    const finish=value=>{clearTimeout(timer);channel.port1.close();channel.port2.close();resolve(value);};
    channel.port1.onmessage=event=>{
      const result=event.data;
      finish(result?.type==='SCHOOLHUB_SHELL_STATUS' && Number.isInteger(result.expected) && Number.isInteger(result.cached) ? result : null);
    };
    timer=setTimeout(()=>finish(null),3000);
    try{worker.postMessage({type:'GET_SHELL_STATUS'},[channel.port2]);}catch(_){finish(null);}
  });
}

function browserNotificationsEnabled() {
  try {
    return typeof Notification !== 'undefined'
      && Notification.permission === 'granted'
      && localStorage.getItem(SCHOOLHUB_BROWSER_NOTIFICATIONS_KEY) === '1';
  } catch (_) { return false; }
}

async function showSchoolHubBrowserNotification(item) {
  if (window.SchoolHubPush?.enabled()) return false;
  if (!item || item.read === true || !browserNotificationsEnabled() || document.visibilityState === 'visible') return false;
  try {
    if (!('serviceWorker' in navigator)) return false;
    const registration = schoolHubServiceWorkerRegistration || await navigator.serviceWorker.ready;
    if (!registration || typeof registration.showNotification !== 'function') return false;
    await registration.showNotification(item.title || 'AlatiphA SchoolHub', {
      body: item.body || '',
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      tag: `schoolhub-${item.id}`,
      renotify: false,
      data: { notificationId: item.id, recipientUid:currentUid, action: item.action || '', url: './?notifications=1' }
    });
    return true;
  } catch (error) {
    console.warn('Could not show browser notification:', error);
    return false;
  }
}

function notificationUnreadCount() {
  return notificationItems.filter(item => item && item.read !== true).length;
}

function updateNotificationBadge() {
  const count = notificationUnreadCount();
  const button = document.getElementById('notificationBtn');
  const badge = document.getElementById('notificationBadge');
  if (button) button.classList.toggle('hidden', !currentUid);
  if (badge) {
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.classList.toggle('hidden', count === 0);
  }
  const pendingButton = document.getElementById('pendingNotificationsBtn');
  if (pendingButton) pendingButton.textContent = count ? `Notifications (${count})` : 'Notifications';
  const disabledButton = document.getElementById('disabledNotificationsBtn');
  if (disabledButton) disabledButton.textContent = count ? `Notifications (${count})` : 'Notifications';
}

function updateBrowserNotificationControls() {
  if (window.SchoolHubPush) { window.SchoolHubPush.render(); return; }
  const status = document.getElementById('notificationBrowserStatus');
  const button = document.getElementById('notificationBrowserToggleBtn');
  if (!status || !button) return;
  if (typeof Notification === 'undefined' || !('serviceWorker' in navigator)) {
    status.textContent = 'Browser notifications are not supported on this device.';
    button.disabled = true;
    button.textContent = 'Not supported';
    return;
  }
  button.disabled = false;
  if (Notification.permission === 'denied') {
    status.textContent = 'Browser notifications are blocked in this browser. Change the site permission to enable them.';
    button.textContent = 'Permission blocked';
    button.disabled = true;
    return;
  }
  if (browserNotificationsEnabled()) {
    status.textContent = 'Browser/PWA notifications are enabled while SchoolHub is running or backgrounded.';
    button.textContent = 'Disable browser notifications';
  } else if (Notification.permission === 'granted') {
    status.textContent = 'Permission is granted, but SchoolHub browser notifications are disabled on this device.';
    button.textContent = 'Enable browser notifications';
  } else {
    status.textContent = 'Enable browser/PWA alerts on this device. In-app notifications work even if you leave this off.';
    button.textContent = 'Enable browser notifications';
  }
}

async function toggleBrowserNotifications() {
  if (window.SchoolHubPush) return window.SchoolHubPush.toggle();
  const button = document.getElementById('notificationBrowserToggleBtn');
  if (!button || typeof Notification === 'undefined') return;
  if (browserNotificationsEnabled()) {
    localStorage.removeItem(SCHOOLHUB_BROWSER_NOTIFICATIONS_KEY);
    updateBrowserNotificationControls();
    return;
  }
  button.disabled = true;
  try {
    const permission = Notification.permission === 'granted'
      ? 'granted'
      : await Notification.requestPermission();
    if (permission === 'granted') localStorage.setItem(SCHOOLHUB_BROWSER_NOTIFICATIONS_KEY, '1');
  } catch (error) {
    console.warn('Notification permission request failed:', error);
  } finally {
    button.disabled = false;
    updateBrowserNotificationControls();
  }
}

function notificationActionButton(item) {
  if (item?.action === 'operations' && currentStatus === 'active') return `<button type="button" class="btn-text notification-open-action" data-id="${escapeHtml(item.id)}">Open stock requests</button>`;
  if (!item || !item.action) return '';
  if (item.action === 'manage-teachers' && isHeadTeacher()) {
    return `<button type="button" class="btn-text notification-open-action" data-id="${escapeHtml(item.id)}">Open Manage Teachers</button>`;
  }
  if (item.action === 'home' && currentStatus === 'active') {
    return `<button type="button" class="btn-text notification-open-action" data-id="${escapeHtml(item.id)}">Open SchoolHub</button>`;
  }
  return '';
}

function renderNotificationCenter() {
  const list = document.getElementById('notificationList');
  if (!list) return;
  const compose = document.getElementById('notificationComposeWrap');
  if (compose) compose.classList.toggle('hidden', !isHeadTeacher());
  updateNotificationBadge();
  updateBrowserNotificationControls();

  if (!currentUid) {
    list.innerHTML = '<div class="empty notification-empty">Sign in to view notifications.</div>';
    return;
  }
  if (notificationLoadError) {
    list.innerHTML = '<div class="empty notification-empty">Could not load notifications: ' + escapeHtml(notificationLoadError) + '</div>';
    return;
  }
  if (!notificationItems.length) {
    list.innerHTML = '<div class="empty notification-empty">No notifications yet.</div>';
    return;
  }

  list.innerHTML = notificationItems.map(item => `
    <article class="notification-item ${item.read === true ? 'is-read' : 'is-unread'}" data-id="${escapeHtml(item.id)}">
      <div class="notification-item-head">
        <strong>${escapeHtml(item.title || 'SchoolHub notification')}</strong>
        ${item.read === true ? '' : '<span class="notification-unread-dot" aria-label="Unread"></span>'}
      </div>
      <p>${escapeHtml(item.body || '')}</p>
      <div class="notification-item-meta">${escapeHtml(notificationTimeText(item.createdAt))}</div>
      <div class="notification-item-actions">
        ${item.read === true ? '' : `<button type="button" class="btn-text notification-mark-read" data-id="${escapeHtml(item.id)}">Mark read</button>`}
        ${notificationActionButton(item)}
      </div>
    </article>
  `).join('');

  list.querySelectorAll('.notification-mark-read').forEach(button => {
    button.addEventListener('click', () => markNotificationRead(button.dataset.id).catch(error => alert('Could not mark notification as read: ' + (error.message || error))));
  });
  list.querySelectorAll('.notification-open-action').forEach(button => {
    button.addEventListener('click', async () => {
      const item = notificationItems.find(entry => entry.id === button.dataset.id);
      if (!item) return;
      await markNotificationRead(item.id).catch(() => {});
      hideNotificationCenter();
      if (item.action === 'manage-teachers' && isHeadTeacher()) {
        showView('manage-teachers');
        renderManageTeachers();
      } else if (item.action === 'operations' && currentStatus === 'active') {
        showView('operations');
      } else if (item.action === 'home' && currentStatus === 'active') {
        showView('home');
      }
    });
  });
}

function showNotificationCenter() {
  const dialog = document.getElementById('notificationCenterDialog');
  if (!dialog || !currentUid) return;
  if (!notificationListenerStarted && FIREBASE_ENABLED) startNotificationListener(firebase.auth().currentUser);
  document.getElementById('profileDropdown')?.classList.add('hidden');
  dialog.classList.remove('hidden');
  renderNotificationCenter();
}

function hideNotificationCenter(preserveRoute = false) {
  if (preserveRoute === true) preserveNotificationRoute(); else clearNotificationRoute();
  document.getElementById('notificationCenterDialog')?.classList.add('hidden');
}

async function markNotificationRead(id) {
  const ref = notificationCollection();
  if (!ref || !id) return;
  await ref.doc(id).update({
    read: true,
    readAt: firebase.firestore.FieldValue.serverTimestamp()
  });
}

async function markAllNotificationsRead() {
  const ref = notificationCollection();
  const unread = notificationItems.filter(item => item && item.read !== true);
  if (!ref || !unread.length) return;
  const batch = firebase.firestore().batch();
  unread.forEach(item => {
    batch.update(ref.doc(item.id), {
      read: true,
      readAt: firebase.firestore.FieldValue.serverTimestamp()
    });
  });
  await batch.commit();
}

function stopNotificationListener() {
  notificationListenerGeneration++;
  notificationLoadError = '';
  if (typeof notificationUnsubscribe === 'function') {
    try { notificationUnsubscribe(); } catch (_) {}
  }
  notificationUnsubscribe = null;
  notificationItems = [];
  notificationListenerUid = '';
  notificationListenerStarted = false;
  updateNotificationBadge();
  renderNotificationCenter();
}

function startNotificationListener(user) {
  if (!FIREBASE_ENABLED || !user || !user.uid) return;
  if (notificationListenerStarted && notificationListenerUid === user.uid) return;
  stopNotificationListener();
  notificationListenerUid = user.uid;
  notificationListenerStarted = true;
  const generation = notificationListenerGeneration;
  const active = () => generation === notificationListenerGeneration && currentUid === user.uid;
  updateNotificationBadge();
  const ref = notificationCollection(user.uid);
  if (!ref) { notificationListenerStarted = false; return; }

  let initialSnapshot = true;
  notificationUnsubscribe = ref.orderBy('createdAt', 'desc').limit(100).onSnapshot({includeMetadataChanges:true}, snapshot => {
    if (!active()) return;
    notificationLoadError = '';
    notificationItems = snapshot.docs.map(doc => ({ id: doc.id, ...(doc.data() || {}) }));
    updateNotificationBadge();
    renderNotificationCenter();

    // A cached first snapshot is not a server baseline. Server catch-up must
    // populate the in-app history without replaying old phone alerts.
    if (snapshot.metadata?.fromCache || snapshot.metadata?.hasPendingWrites) return;
    if (!initialSnapshot) {
      snapshot.docChanges().forEach(change => {
        if (change.type !== 'added') return;
        const item = { id: change.doc.id, ...(change.doc.data() || {}) };
        showSchoolHubBrowserNotification(item);
      });
    }
    initialSnapshot = false;
  }, error => {
    if (!active()) return;
    notificationListenerStarted = false;
    notificationLoadError = error.message || String(error);
    console.warn('Notification listener failed:', error);
    updateNotificationBadge();
    renderNotificationCenter();
  });
}

function recordExplicitSchoolSignIn(method) {
  if (!FIREBASE_ENABLED || !firebase.auth().currentUser || navigator.onLine === false) return Promise.resolve();
  return firebase.functions().httpsCallable('recordSchoolSignIn')({ method })
    .catch(error => console.warn('Could not record SchoolHub sign-in notification:', error));
}

async function sendSchoolAnnouncement() {
  const input = document.getElementById('notificationAnnouncementBody');
  const button = document.getElementById('notificationSendAnnouncementBtn');
  const status = document.getElementById('notificationAnnouncementStatus');
  if (!input || !button || !status || !isHeadTeacher()) return;
  const body = input.value.trim();
  if (!body) { status.textContent = 'Enter an announcement first.'; return; }
  button.disabled = true;
  status.textContent = 'Sending announcement…';
  try {
    const result = await safetyCall('sendSchoolAnnouncement', { body });
    input.value = '';
    status.textContent = result.sent
      ? `Announcement sent to ${result.sent} active teacher${result.sent === 1 ? '' : 's'}.`
      : 'There are no active teacher accounts to receive this announcement.';
  } catch (error) {
    status.textContent = `Could not send announcement: ${error.message || error}`;
  } finally {
    button.disabled = false;
  }
}

async function checkPendingApprovalStatus() {
  const status = document.getElementById('pendingNotificationStatus');
  const user = firebase.auth().currentUser;
  if (!user || !status) return;
  status.textContent = 'Checking your approval status…';
  try {
    await user.reload();
    const snap = await firebase.firestore().collection('users').doc(user.uid).get({ source: 'server' });
    const data = snap.exists ? (snap.data() || {}) : null;
    if(data?.status==='pending'&&data.provisionedByHead&&user.emailVerified){
      await user.getIdToken(true);
      await safetyCall('activateProvisionedTeacher',{});
      status.textContent='Email verified. Opening your school…';
      setTimeout(() => window.location.reload(), 350);
      return;
    }
    if (data && data.status === 'pending') {
      status.textContent = data.provisionedByHead?'Your account is waiting for email verification. Open the verification message or try signing in again.':'Still waiting for Head Teacher approval.';
      return;
    }
    status.textContent = 'Your account status changed. Refreshing SchoolHub…';
    setTimeout(() => window.location.reload(), 350);
  } catch (error) {
    status.textContent = `Could not check now: ${error.message || error}`;
  }
}

function initNotificationUi() {
  document.getElementById('notificationBtn')?.addEventListener('click', showNotificationCenter);
  document.getElementById('profileNotificationsBtn')?.addEventListener('click', showNotificationCenter);
  document.getElementById('pendingNotificationsBtn')?.addEventListener('click', showNotificationCenter);
  document.getElementById('disabledNotificationsBtn')?.addEventListener('click', showNotificationCenter);
  document.getElementById('notificationCenterCloseBtn')?.addEventListener('click', hideNotificationCenter);
  document.getElementById('notificationCenterDialog')?.addEventListener('click', event => {
    if (event.target && event.target.id === 'notificationCenterDialog') hideNotificationCenter();
  });
  document.getElementById('notificationMarkAllReadBtn')?.addEventListener('click', () => {
    markAllNotificationsRead().catch(error => alert('Could not mark notifications as read: ' + (error.message || error)));
  });
  document.getElementById('notificationBrowserToggleBtn')?.addEventListener('click', toggleBrowserNotifications);
  document.getElementById('notificationSendAnnouncementBtn')?.addEventListener('click', sendSchoolAnnouncement);
  document.getElementById('pendingCheckStatusBtn')?.addEventListener('click', checkPendingApprovalStatus);
  updateNotificationBadge();
  updateBrowserNotificationControls();
}
/* ---------- end Notifications / Communication v1 ---------- */


function initAuth() {
  if (!FIREBASE_ENABLED) {
    // Accounts not configured — app behaves exactly as it always has.
    initLockScreen();
    proceedToApp();
    return;
  }

  if (!window.firebase || typeof window.firebase.initializeApp !== 'function' || typeof window.firebase.auth !== 'function') {
    hideSessionRestoring();
    renderAuthForm();
    showAuthGate();
    setAuthError('SchoolHub could not load its secure sign-in service. Your saved records are still on this device. Connect when possible, then refresh.');
    return;
  }

  firebase.initializeApp(window.FIREBASE_CONFIG);

  // v38.9: explicitly persist Firebase authentication locally. This makes
  // reopening or refreshing the PWA a session restoration event, not a new
  // login event. The login form is kept hidden until Firebase has definitively
  // reported the authentication state.
  const authPersistenceReady = firebase.auth().setPersistence(firebase.auth.Auth.Persistence.LOCAL)
    .catch(err => {
      console.warn('Could not set LOCAL auth persistence; Firebase will use its current persistence mode.', err);
    });

  const pwInput = document.getElementById('authPassword');
  const pwToggle = document.getElementById('authPasswordToggle');
  pwToggle.addEventListener('click', () => {
    const showing = pwInput.type === 'text';
    pwInput.type = showing ? 'password' : 'text';
    pwToggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
    pwToggle.setAttribute('aria-pressed', String(!showing));
    pwToggle.classList.toggle('showing', !showing);
  });
  document.getElementById('authConfirmToggle').addEventListener('click', () => {
    const input = document.getElementById('authConfirmPassword');
    const button = document.getElementById('authConfirmToggle');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    button.setAttribute('aria-label', showing ? 'Show confirm password' : 'Hide confirm password');
    button.setAttribute('aria-pressed', String(!showing));
    button.classList.toggle('showing', !showing);
  });
  ['authEmail', 'authPassword', 'authConfirmPassword'].forEach(id => {
    document.getElementById(id).addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); document.getElementById('authSubmitBtn').click(); }
    });
  });

  document.getElementById('authToggleModeBtn').addEventListener('click', () => {
    authMode = authMode === 'login' ? 'signup' : 'login';
    renderAuthForm();
  });

  document.getElementById('authSubmitBtn').addEventListener('click', () => {
    const email = document.getElementById('authEmail').value.trim();
    const password = document.getElementById('authPassword').value;
    if (!email || !password) { setAuthError('Enter an email and password.'); return; }
    if (!document.getElementById('authEmail').checkValidity()) { setAuthError('Enter a valid email address.'); return; }
    if (authMode === 'signup' && password.length < 6) { setAuthError('Use a password with at least 6 characters.'); return; }
    if (authMode === 'signup' && password !== document.getElementById('authConfirmPassword').value) { setAuthError('Your passwords do not match. Please try again.'); return; }
    if (authMode === 'login') {
      firebase.auth().signInWithEmailAndPassword(email, password)
        .then(() => recordExplicitSchoolSignIn('password'))
        .catch(err => setAuthError(err.message));
    } else {
      firebase.auth().createUserWithEmailAndPassword(email, password)
        .then(result => SchoolHubEmailVerification.send(result.user))
        .catch(err => setAuthError(err.message));
    }
  });

  document.getElementById('authGoogleBtn').addEventListener('click', () => {
    const button = document.getElementById('authGoogleBtn');
    const label = document.getElementById('authGoogleBtnLabel');
    button.disabled = true;
    const originalLabel = label.textContent;
    label.textContent = 'Opening Google…';
    const provider = new firebase.auth.GoogleAuthProvider();
    // Always let the person choose an account instead of silently using a
    // different Google account that may already be signed in on the device.
    provider.setCustomParameters({ prompt: 'select_account' });

    authPersistenceReady
      .then(() => firebase.auth().signInWithPopup(provider))
      .then(() => recordExplicitSchoolSignIn('google'))
      .catch(err => {
        if (err && err.code === 'auth/account-exists-with-different-credential') {
          setAuthError('An account already exists with this email. Sign in with your email and password first, then contact the Head Teacher if you need help linking Google.');
        } else if (err && err.code !== 'auth/popup-closed-by-user') {
          setAuthError(err && err.message ? err.message : 'Google sign-in could not be completed.');
        }
      })
      .finally(() => {
        button.disabled = false;
        label.textContent = originalLabel;
      });
  });

  document.getElementById('authForgotBtn').addEventListener('click', () => {
    const email = document.getElementById('authEmail').value.trim();
    if (!email) { setAuthError('Enter your email above first, then tap this again.'); return; }
    firebase.auth().sendPasswordResetEmail(email)
      .then(() => alert('Password reset email sent to ' + email))
      .catch(err => setAuthError(err.message));
  });

  document.getElementById('authGuestBtn').addEventListener('click', () => {
    if (guestTrialRemaining() <= 0) { updateGuestTrialUI(); return; }
    if (localStorage.getItem(GUEST_TRIAL_KEY) === null) localStorage.setItem(GUEST_TRIAL_KEY, String(Date.now()));
    sessionGeneration += 1;
    localStorage.setItem(GUEST_MODE_KEY, '1');
    currentUid = null;
    currentSchoolId = null;
    currentRole = null;
    currentStatus = null;
    currentUserData = null;
    currentAssignedClassIds = [];
    currentAssignedSubjectIds = [];
    sessionReady = true;
    sessionDataReady = true;
    hideAuthGate();
    initLockScreen();
    proceedToApp();
  });

  document.getElementById('logoutBtn').addEventListener('click', signOutAndReset);
  document.getElementById('schoolChoiceLogoutBtn').addEventListener('click', signOutAndReset);
  document.getElementById('pendingLogoutBtn').addEventListener('click', signOutAndReset);
  document.getElementById('disabledLogoutBtn').addEventListener('click', signOutAndReset);

  let appStarted = false;

  document.getElementById('registerSchoolBtn').addEventListener('click', () => {
    const name = document.getElementById('regSchoolName').value.trim();
    const address = document.getElementById('regSchoolAddress').value.trim();
    const email = document.getElementById('regSchoolEmail').value.trim();
    if (!name) { setSchoolChoiceError('Enter a school name.'); return; }
    registerSchool(name, address, email).then(joinCode => {
      const token = sessionGeneration;
      const uid = currentUid;
      const schoolId = currentSchoolId;
      hideSchoolChoiceGate();
      hideSyncingMessage(); hideAuthGate();
      initLockScreen();
      sessionReady = true;
      sessionDataReady = true;
      appStarted = true;
      // The new school's local workspace is ready. Upload in the background:
      // a slow/offline mobile connection must not hold navigation behind a gate.
      proceedToApp();
      renderQuickAccessList();
      refreshProfileMenu();
      alert(`School registered! Your join code is ${joinCode} — share this with your teachers. You can view it again anytime in Setup.`);
      return pushAllFieldsNow().catch(err => {
        if (!isCurrentSession(token, uid, schoolId)) return;
        console.warn('Initial school upload failed:', err);
        alert('Your school is registered and your data is saved on this device. Cloud upload could not finish. Retry from Sync Center when your connection is ready.');
      });
    }).catch(err => setSchoolChoiceError(err.message));
  });

  document.getElementById('joinSchoolBtn').addEventListener('click', () => {
    const code = document.getElementById('joinCodeInput').value.trim();
    if (!code) { setSchoolChoiceError('Enter a join code.'); return; }
    if (hasExistingLocalData()) {
      const ok = confirm("You have existing data on this device that won't transfer if you join a school. Export a Backup first from Setup if you want to keep it. Continue joining anyway?");
      if (!ok) return;
    }
    joinSchoolWithCode(code).then(() => {
      hideSchoolChoiceGate();
      showPendingGate();
    }).catch(err => setSchoolChoiceError(err.message));
  });

  // Firebase restores its locally persisted user independently of the
  // persistence setting. Register immediately; do not gate startup on this
  // separate persistence operation.
  firebase.auth().onAuthStateChanged(user => {
    // During an explicit logout, never let the transient persisted Firebase
    // user state re-enter the authentication loading path. The sign-out
    // handler has already shown a clean login form immediately.
    if (manualSignOutInProgress && user) return;
    // Repeated notification of the already-open account is a recheck, not a
    // new login. Keep its current page, account menu and session generation.
    if (resumeExistingSchoolHubSession(user)) return;

    const token = ++sessionGeneration;

    if (user) {
      currentUid = user.uid;
      startNotificationListener(user);
      currentSchoolId = null;
      currentRole = null;
      currentStatus = null;
      currentAssignedClassIds = [];
      currentAssignedSubjectIds = [];
      currentUserData = null;
      sessionReady = false;
      localStorage.removeItem(GUEST_MODE_KEY);
      // v38.9: auth state is still unknown to the UI until the account profile
      // has been resolved. Keep the sign-in form completely hidden during this
      // short restoration window.
      showSessionRestoring();

      resolveSchoolHubStartup(user, token).then(async startup => {
        if (startup.ownerAdministration || startup.cancelled) return;
        if (!isCurrentSession(token, user.uid, null)) return;
        if (startup.cached) {
          if (startup.cached.role === 'parent') { location.replace('./parent.html'); return; }
          startCachedAuthenticatedSession(user, startup.cached);
          appStarted = true;
          verifyCachedStartupInBackground(token, user.uid, startup.cached.schoolId);
          return;
        }
        const userDoc = startup.snapshot;
        let data = userDoc.exists ? userDoc.data() : null;
        if (data?.role === 'parent') { location.replace('./parent.html'); return; }
        if(window.SchoolHubServiceAccess)data=await withSessionVerificationDeadline(SchoolHubServiceAccess.verify(data));
        if(!isCurrentSession(token,user.uid,null))return;
        if(data?.schoolId&&data.status==='active'&&String(data.email||'').trim().toLowerCase()!==String(user.email||'').trim().toLowerCase()){
          await withSessionVerificationDeadline(user.getIdToken(true));
          const result=await withSessionVerificationDeadline(firebase.functions().httpsCallable('synchronizeLoginEmail')({}));
          if(!isCurrentSession(token,user.uid,null))return;
          data={...data,email:result.data.email,pendingLoginEmail:result.data.pendingEmail};
        }
        if(!window.SchoolHubEmailVerification)await withSessionVerificationDeadline(new Promise(resolve=>window.addEventListener('schoolhub-email-verification-ready',resolve,{once:true})));
        if(!isCurrentSession(token,user.uid,null))return;
        if(SchoolHubEmailVerification.required(user,data)){
          clearVerifiedLocalSession(user.uid);hideSessionRestoring();hideSyncingMessage();hideAuthGate();hideSchoolChoiceGate();hidePendingGate();hideDisabledGate();SchoolHubEmailVerification.show(user);if(data?.provisionedByHead&&navigator.onLine!==false)SchoolHubEmailVerification.send(user);return;
        }
        SchoolHubEmailVerification.hide();
        if(data?.status==='pending'&&data.provisionedByHead&&user.emailVerified){
          try{
            await withSessionVerificationDeadline(user.getIdToken(true));
            const activated=await withSessionVerificationDeadline(safetyCall('activateProvisionedTeacher',{}));
            if(!isCurrentSession(token,user.uid,null))return;
            if(activated.status==='active'&&activated.schoolId===data.schoolId)data={...data,status:'active'};
          }catch(error){console.warn('Teacher email verified; account activation awaits retry:',error);}
        }
        currentUserData = data || null;
        const authProfileUpdates = {};
        if (data && data.schoolId && firebase.auth().currentUser) {
          const authUser = firebase.auth().currentUser;
          if (!data.displayName && authUser.displayName) authProfileUpdates.displayName = authUser.displayName;
        }
        currentAssignedClassIds = data && Array.isArray(data.assignedClassIds) ? data.assignedClassIds : [];
        currentAssignedSubjectIds = data && Array.isArray(data.assignedSubjectIds) ? data.assignedSubjectIds : [];

        if (!data || !data.schoolId || ['rejected','removed'].includes(data.status)) {
          clearVerifiedLocalSession(user.uid);
          currentSchoolId = null; currentRole = null; currentStatus = null;
          hideSessionRestoring(); hideSyncingMessage(); hideAuthGate(); hideDisabledGate();
          showSchoolChoiceGate();
          return;
        }
        if (data.status === 'pending') {
          currentSchoolId = null; currentRole = data.role; currentStatus = 'pending';
          hideSessionRestoring(); hideSyncingMessage(); hideAuthGate(); hideDisabledGate();
          showPendingGate(data);
          return;
        }
        if (data.status !== 'active') {
          currentSchoolId = null; currentRole = data.role; currentStatus = data.status || 'disabled';
          hideSessionRestoring(); hideSyncingMessage(); hideAuthGate(); hidePendingGate();
          showDisabledGate();
          return;
        }

        currentSchoolId = data.schoolId;
        currentRole = data.role;
        if (currentRole === 'teacher') redactCachedStaff();
        currentStatus = 'active';
        saveVerifiedLocalSession(user, data);
        window.SchoolHubServiceAccess?.watch(data,token,user.uid);
        offlineAuthenticatedMode = false;
        updateOfflineModeBanner();

        // This cosmetic profile repair is not required to open the school.
        // Keep it best-effort so a slow write cannot hold the dashboard closed.
        if (Object.keys(authProfileUpdates).length) {
          firebase.firestore().collection('users').doc(user.uid).set(authProfileUpdates, { merge: true })
            .catch(error => console.warn('Optional account profile update remains pending:', error));
        }

        return Promise.resolve().then(() => {
          if (!isCurrentSession(token, user.uid, data.schoolId)) return;

          // Revision 3: data-changing cloud synchronization stays blocked
          // until Firestore hydration has finished for this school session.
          sessionReady = true;
          sessionDataReady = false;
          cloudHydrationInProgress = true;

          // The local cache is namespaced by currentSchoolId, so this does not
          // expose another school's records. A new device shows its empty local
          // workspace while the verified account's cloud data loads.
          hideSessionRestoring(); hideSyncingMessage(); hideAuthGate(); hidePendingGate(); hideDisabledGate();
          initLockScreen();
          if (!appStarted) appStarted = true;
          proceedToApp();

          // proceedToApp already restored the saved page. Sync completion
          // refreshes the current view without a second startup navigation.
          pullCloudData(token).then(() => {
            if (!isCurrentSession(token, user.uid, data.schoolId)) return;
            loadSettingsForm();
            refreshProfileMenu();
            renderHome();
            renderClasses(); renderStudents(); renderSubjects(); renderStaff(); renderQuickAccessList();
            // Re-render the page the user is actually on. Do not call
            // showView('home') and do not change the saved navigation.
            const restored = getSavedNavigation();
            if (restored.view === 'attendance') {
              showView('attendance');
              setAttendanceMode(restored.attendanceTab);
            } else {
              showView(restored.view);
            }
            revealSchoolStartup();
            startBackgroundImageSync(token, user.uid, data.schoolId);
          }).catch(err => {
            if (!isCurrentSession(token, user.uid, data.schoolId)) return;
            console.warn('Background cloud synchronization failed:', err);
            deferReconnectAfterFailure(err);
            if (isLikelyOfflineError(err)) {
              offlineAuthenticatedMode = true;
              updateOfflineModeBanner('Cloud data is unavailable right now. Your saved workspace and pending changes remain on this device.');
            }
            const sub = document.getElementById('welcomeSubtext');
            if (sub) sub.textContent = 'Cloud sync is taking longer than expected. You can retry from the profile menu.';
            // Hydration has a bounded terminal state; a failed remote read
            // must not trap a verified session behind the startup gate.
            const saved=getSavedNavigation();
            showView(saved.view);
            if(saved.view==='attendance')setAttendanceMode(saved.attendanceTab);
            revealSchoolStartup();
          });
        });
      }).catch(err => {
        if (token !== sessionGeneration || currentUid !== user.uid) return;
        const cached = loadVerifiedLocalSession(user);
        if (cached && isLikelyOfflineError(err)) {
          console.warn('Account profile unavailable; opening verified offline session.', err);
          deferReconnectAfterFailure(err);
          startCachedAuthenticatedSession(user, cached);
          appStarted = true;
          return;
        }
        sessionReady = false;
        offlineAuthenticatedMode = false;
        hideSessionRestoring();
        hideSyncingMessage();
        renderAuthForm();
        showAuthGate();
        if (isLikelyOfflineError(err)) {
          const diagnostic = captureStartupFailure(user);
          setAuthError('SchoolHub could not open your saved school access offline. ' + diagnostic + ' Connect to retry; do not clear browser storage.');
        } else setAuthError('Could not load your account: ' + err.message);
      });
    } else {
      stopNotificationListener();
      offlineAuthenticatedMode = false;
      updateOfflineModeBanner();
      hideSessionRestoring();
      // The Firebase callback is the final authority that no account is signed
      // in. Invalidate every pending operation from the previous account.
      resetWorkspaceState();
      if (localStorage.getItem(GUEST_MODE_KEY)) {
        if (!enforceGuestTrial()) { renderAuthForm(); return; }
        sessionReady = true;
        sessionDataReady = true;
        hideAuthGate(); hideSchoolChoiceGate(); hidePendingGate(); hideDisabledGate();
        initLockScreen();
        if (!appStarted) { appStarted = true; proceedToApp(); }
        else {
          renderQuickAccessList(); renderHome();
          const restored = getSavedNavigation();
          if (restored.view === 'attendance') { showView('attendance'); setAttendanceMode(restored.attendanceTab); }
          else showView(restored.view);
        }
      } else {
        hideSchoolChoiceGate(); hidePendingGate(); hideDisabledGate();
        renderAuthForm();
        showPublicLanding();
      }
    }
  });
}

/* ---------- theme (Light / Dark / System) ---------- */
const THEME_KEY = 'arc_theme';
const THEME_CYCLE = ['system', 'light', 'dark'];

const THEME_ICONS = {
  system: '<svg viewBox="0 0 24 24" width="18" height="18"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor"/></svg>',
  light: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="4.2" y1="4.2" x2="5.6" y2="5.6"/><line x1="18.4" y1="18.4" x2="19.8" y2="19.8"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/><line x1="4.2" y1="19.8" x2="5.6" y2="18.4"/><line x1="18.4" y1="5.6" x2="19.8" y2="4.2"/></svg>',
  dark: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/></svg>'
};

function applyTheme(value) {
  if (value === 'light' || value === 'dark') {
    document.documentElement.setAttribute('data-theme', value);
  } else {
    document.documentElement.removeAttribute('data-theme'); // system: follow OS via CSS media query
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const isLight = value === 'light' || (value === 'system' && window.matchMedia('(prefers-color-scheme: light)').matches);
    meta.setAttribute('content', isLight ? '#F1EFE6' : '#16241C');
  }
  const btn = document.getElementById('themeToggle');
  btn.innerHTML = THEME_ICONS[value];
  btn.setAttribute('aria-label', `Theme: ${value}. Tap to change.`);
}

function initTheme() {
  let current = localStorage.getItem(THEME_KEY) || 'system';
  applyTheme(current);
  document.getElementById('themeToggle').addEventListener('click', () => {
    const idx = THEME_CYCLE.indexOf(current);
    current = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    localStorage.setItem(THEME_KEY, current);
    applyTheme(current);
  });
}

/* ---------- PIN lock (local only — a privacy screen for a shared phone) ---------- */
const PIN_KEY = 'arc_pin_hash';

async function sha256Hex(text) {
  const enc = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest('SHA-256', enc);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function isPinSet() { return !!localStorage.getItem(PIN_KEY); }

function renderPinSection() {
  const wrap = document.getElementById('pinStatusWrap');
  if (!isPinSet()) {
    wrap.innerHTML = `
      <input type="password" inputmode="numeric" pattern="[0-9]*" id="newPinInput" placeholder="New PIN (4-8 digits)" maxlength="8">
      <input type="password" inputmode="numeric" pattern="[0-9]*" id="confirmPinInput" placeholder="Confirm PIN" maxlength="8">
      <button id="setPinBtn" class="btn-primary">Set PIN</button>
      <p class="hint">This PIN hides the app on this device; your account and school permissions still apply. There is currently no failed-attempt limit. If you forget the PIN, clearing this site's data removes the lock but also erases any unsynced records on this device.</p>
    `;
    document.getElementById('setPinBtn').addEventListener('click', async () => {
      const pin = document.getElementById('newPinInput').value.trim();
      const confirmVal = document.getElementById('confirmPinInput').value.trim();
      if (!/^\d{4,8}$/.test(pin)) { alert('PIN must be 4-8 digits.'); return; }
      if (pin !== confirmVal) { alert('PINs do not match.'); return; }
      localStorage.setItem(PIN_KEY, await sha256Hex(pin));
      alert('PIN set. The app will now ask for this PIN each time it opens.');
      renderPinSection();
    });
  } else {
    wrap.innerHTML = `
      <p class="hint">PIN lock is enabled on this device. There is currently no failed-attempt limit; your account and school permissions still apply.</p>
      <input type="password" inputmode="numeric" pattern="[0-9]*" id="currentPinInput" placeholder="Current PIN" maxlength="8">
      <input type="password" inputmode="numeric" pattern="[0-9]*" id="newPinInput2" placeholder="New PIN (leave blank to just remove)" maxlength="8">
      <button id="changePinBtn" class="btn-primary">Update</button>
      <button id="removePinBtn" class="btn-text">Remove PIN</button>
    `;
    document.getElementById('changePinBtn').addEventListener('click', async () => {
      const current = document.getElementById('currentPinInput').value.trim();
      const newPin = document.getElementById('newPinInput2').value.trim();
      if (await sha256Hex(current) !== localStorage.getItem(PIN_KEY)) { alert('Current PIN is incorrect.'); return; }
      if (!newPin) { alert('Enter a new PIN, or use Remove PIN instead.'); return; }
      if (!/^\d{4,8}$/.test(newPin)) { alert('PIN must be 4-8 digits.'); return; }
      localStorage.setItem(PIN_KEY, await sha256Hex(newPin));
      alert('PIN updated.');
      renderPinSection();
    });
    document.getElementById('removePinBtn').addEventListener('click', async () => {
      const current = document.getElementById('currentPinInput').value.trim();
      if (await sha256Hex(current) !== localStorage.getItem(PIN_KEY)) { alert('Current PIN is incorrect.'); return; }
      if (!confirm('Remove PIN lock? The app will open without asking for a PIN from now on.')) return;
      localStorage.removeItem(PIN_KEY);
      alert('PIN lock removed.');
      renderPinSection();
    });
  }
  window.SchoolHubSecretVisibility?.enhance(wrap);
}

let lockScreenBound = false;
function initLockScreen() {
  if (!document.documentElement.classList.contains('locked')) return;
  if (lockScreenBound) { document.getElementById('lockPinInput').focus(); return; }
  lockScreenBound = true;
  const input = document.getElementById('lockPinInput');
  const error = document.getElementById('lockError');
  const unlock = async () => {
    const val = input.value.trim();
    if (!val) return;
    const hash = await sha256Hex(val);
    if (hash === localStorage.getItem(PIN_KEY)) {
      document.documentElement.classList.remove('locked');
      input.value = '';
      error.classList.add('hidden');
      if (typeof flushNotificationTap === 'function') flushNotificationTap();
    } else {
      error.classList.remove('hidden');
      input.value = '';
      input.focus();
    }
  };
  document.getElementById('lockUnlockBtn').addEventListener('click', unlock);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') unlock(); });
  input.focus();
}

function proceedToApp() {
  if (!enforceGuestTrial()) return;
  if (FIREBASE_ENABLED && !sessionReady) return;
  if (FIREBASE_ENABLED && currentUid && currentStatus !== 'active') return;
  if (currentStatus === 'active' && sessionReady) hideSessionRestoring();
  document.documentElement.classList.remove('publicLanding');
  ensureDefaults();
  renderPinSection();
  if (!FIREBASE_ENABLED || sessionDataReady) loadSettingsForm();

  // Once account access is verified, show the locally saved workspace at once.
  // Cloud hydration continues in the background; its existing barrier still
  // prevents cloud writes until the school data pull reaches a safe terminal state.
  if (sessionDataReady) {
    if(typeof maybeOpenAccountSecurity==='function')maybeOpenAccountSecurity();
    const restored = getSavedNavigation();
    if (restored.view === 'attendance') {
      showView('attendance');
      setAttendanceMode(restored.attendanceTab);
    } else {
      showView(restored.view);
    }
    if (typeof revealSchoolStartup === 'function') revealSchoolStartup();
  } else {
    const restored = getSavedNavigation();
    if (restored.view === 'attendance') {
      showView('attendance');
      setAttendanceMode(restored.attendanceTab);
    } else {
      showView(restored.view);
    }
    const statusButton = document.getElementById('syncStatusBtn');
    if (statusButton) {
      statusButton.dataset.state = 'pending';
      statusButton.textContent = 'Loading saved workspace';
      statusButton.title = 'Your verified workspace is open. Cloud data is refreshing in the background.';
      statusButton.setAttribute('aria-label', statusButton.textContent + '. ' + statusButton.title);
    }
  }
}

/* ---------- v40 true offline-first authenticated mode ---------- */
window.addEventListener('offline', () => {
  if (FIREBASE_ENABLED && currentUid && currentSchoolId && currentStatus === 'active') {
    offlineAuthenticatedMode = true;
  }
  updateOfflineModeBanner();
  try { renderCloudSyncStatus(); } catch (e) {}
});

window.addEventListener('online', () => {
  updateOfflineModeBanner('Internet connection detected. Revalidating your school account…');
  if (FIREBASE_ENABLED && currentUid) startNotificationListener(firebase.auth().currentUser);
  runSchoolHubBackgroundSync('online').catch(() => {});
});

setTimeout(() => updateOfflineModeBanner(), 0);

/* ---------- init ---------- */
initTheme();
initNotificationUi();
initAuth();

function setServiceWorkerDiagnostic(message) {
  try {
    if (message) localStorage.setItem(SCHOOLHUB_SW_ERROR_KEY, String(message));
    else localStorage.removeItem(SCHOOLHUB_SW_ERROR_KEY);
  } catch (_) {}
}

function markSchoolHubUpdateReady(workerState = 'installed') {
  try { localStorage.setItem(SCHOOLHUB_SW_UPDATE_READY_KEY, String(Date.now())); } catch (_) {}
  const status = document.getElementById('aboutUpdateStatus');
  if (status) status.textContent = `A SchoolHub update is ready (${workerState}). Reload when convenient to use the new version.`;
  const badge = document.getElementById('aboutUpdateBadge');
  if (badge) { badge.textContent = 'Update ready'; badge.dataset.state = 'available'; }
  window.dispatchEvent(new CustomEvent('schoolhub-sw-update-ready', { detail: { state: workerState } }));
}

function observeSchoolHubServiceWorker(registration) {
  if (!registration || registration.__schoolHubObserved) return;
  registration.__schoolHubObserved = true;
  const watchWorker = worker => {
    if (!worker || worker.__schoolHubObserved) return;
    worker.__schoolHubObserved = true;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' && navigator.serviceWorker.controller) markSchoolHubUpdateReady('installed');
      if (worker.state === 'redundant') {
        let specific=false;
        try{specific=!!localStorage.getItem(SCHOOLHUB_SW_ERROR_KEY);}catch(_){}
        if(!specific)setServiceWorkerDiagnostic('A service worker update became redundant before activation.');
      }
    });
  };
  watchWorker(registration.installing);
  registration.addEventListener('updatefound', () => watchWorker(registration.installing));
  if (registration.waiting) markSchoolHubUpdateReady('waiting');
}

async function checkSchoolHubServiceWorkerUpdate(reason = 'scheduled') {
  const registration = schoolHubServiceWorkerRegistration || await navigator.serviceWorker.getRegistration('./');
  if (!registration || navigator.onLine === false) return false;
  try {
    schoolHubServiceWorkerRegistration = registration;
    await registration.update();
    try { localStorage.setItem(SCHOOLHUB_SW_LAST_CHECK_KEY, String(Date.now())); } catch (_) {}
    setServiceWorkerDiagnostic('');
    return true;
  } catch (error) {
    setServiceWorkerDiagnostic(error && error.message ? error.message : String(error));
    console.warn(`SchoolHub service worker update check failed (${reason}):`, error);
    return false;
  }
}

function scheduleSchoolHubServiceWorkerUpdates(registration) {
  clearInterval(schoolHubServiceWorkerUpdateTimer);
  schoolHubServiceWorkerUpdateTimer = setInterval(() => checkSchoolHubServiceWorkerUpdate('periodic'), SCHOOLHUB_SW_UPDATE_INTERVAL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || navigator.onLine === false) return;
    const last = Number(localStorage.getItem(SCHOOLHUB_SW_LAST_CHECK_KEY) || 0);
    if (!last || Date.now() - last >= SCHOOLHUB_SW_UPDATE_INTERVAL_MS) checkSchoolHubServiceWorkerUpdate('foreground');
  });
  if (registration) requestSchoolHubBackgroundSync('service-worker-ready');
}

async function registerSchoolHubServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    schoolHubServiceWorkerHadController = !!navigator.serviceWorker.controller;
    const registration = await window.schoolHubRegisterWorker();
    schoolHubServiceWorkerRegistration = registration;
    setServiceWorkerDiagnostic('');
    observeSchoolHubServiceWorker(registration);
    scheduleSchoolHubServiceWorkerUpdates(registration);
    requestPendingNotificationTap();
    return registration;
  } catch (error) {
    setServiceWorkerDiagnostic(error && error.message ? error.message : String(error));
    console.error('SchoolHub service worker registration failed:', error);
    return null;
  }
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (schoolHubServiceWorkerHadController) markSchoolHubUpdateReady('activated');
    schoolHubServiceWorkerHadController = true;
  });
  navigator.serviceWorker.addEventListener('message', event => {
    if (event.data?.type === 'SCHOOLHUB_SHELL_INSTALL_FAILED') {
      const asset = String(event.data.asset || 'unknown asset').slice(0, 160);
      const version = /^\d+\.\d+\.\d+$/.test(event.data.version || '') ? event.data.version : 'new version';
      setServiceWorkerDiagnostic(`Version ${version} could not cache ${asset}. The current version remains available.`);
      return;
    }
    if (event.data && event.data.type === 'OPEN_NOTIFICATIONS') {
      queueNotificationTap(event.data);
      return;
    }
    if (event.data?.type === 'SCHOOLHUB_WORKER_SYNC_COMPLETE') {
      if (currentUid && sessionReady) runSchoolHubBackgroundSync('worker-complete').catch(() => {});
      return;
    }
    if (!event.data || event.data.type !== 'SCHOOLHUB_BACKGROUND_SYNC') return;
    const source = event.source;
    const syncId = event.data.syncId;
    runSchoolHubBackgroundSync('service-worker').then(ok => {
      if (source && typeof source.postMessage === 'function') source.postMessage({ type: 'SCHOOLHUB_BACKGROUND_SYNC_RESULT', syncId, ok: ok !== false });
    }).catch(error => {
      console.warn('Service worker background sync handler failed:', error);
      if (source && typeof source.postMessage === 'function') source.postMessage({ type: 'SCHOOLHUB_BACKGROUND_SYNC_RESULT', syncId, ok: false });
    });
  });
  window.addEventListener('load', registerSchoolHubServiceWorker);
}

setTimeout(() => { try { renderFloatingPill(); } catch (e) { console.warn('Floating pill navigation:', e); } }, 0);

/* ---------- v40 Bulk Selection & Safe Delete ---------- */
const bulkSelectionsV40={students:new Set(),staff:new Set(),classes:new Set(),subjects:new Set()};
function bulkVisibleRecordsV40(kind){
  if(kind==='students'){
    return currentStudentTableRows();
  }
  if(kind==='classes') return isTeacher()?[]:getAccessibleClasses();
  if(kind==='subjects') return subjectArrangeMode?[]:sortSubjectsByOrder(DB.get(KEYS.subjects,[]));
  if(kind==='staff'){
    if(!canManageStaffWorkspace())return [];
    const search=String(document.getElementById('staffSearch')?.value||'').trim().toLowerCase();
    const fields=StaffTransfer.columns(STAFF_FIELDS);
    return DB.get(KEYS.staff,[]).filter(st=>!search||fields.some(f=>String(st[f.key]||'').toLowerCase().includes(search)));
  }
  return [];
}
function bulkRefreshToolbarV40(kind){
  const host=document.querySelector(`.bulk-selection-toolbar[data-kind="${kind}"]`); if(!host)return;
  const set=bulkSelectionsV40[kind], ids=bulkVisibleRecordsV40(kind).map(x=>String(x.id));
  host.querySelector('.bulk-count').textContent=`${set.size} selected`;
  const del=host.querySelector('.bulk-delete-btn');del.textContent=`Delete Selected (${set.size})`;del.disabled=!set.size;
  host.querySelector('.bulk-select-all').checked=!!ids.length&&ids.every(id=>set.has(id));
  host.querySelector('.bulk-unselect-all').checked=!!ids.length&&ids.every(id=>!set.has(id));
}
function syncBulkRowChecksV40(kind,list,rowSelector,rows,set){
  const candidates=Array.from(list.querySelectorAll(rowSelector)).filter(el=>!el.querySelector('.edit-row'));
  rows.forEach((record,i)=>{
    const row=candidates[i];if(!row)return;
    const id=String(record.id);
    const existing=Array.from(row.children).filter(el=>el.classList&&el.classList.contains('bulk-record-select'));
    let wrap=existing.shift();existing.forEach(el=>el.remove());
    if(!wrap){wrap=document.createElement('span');wrap.className='bulk-record-select';row.insertBefore(wrap,row.firstChild);}
    wrap.dataset.bulkKind=kind;wrap.dataset.bulkId=id;
    let cb=wrap.querySelector('.bulk-record-check');
    if(!cb){cb=document.createElement('input');cb.type='checkbox';cb.className='bulk-record-check';wrap.replaceChildren(cb);}
    cb.setAttribute('aria-label',`Select ${record.name||'record'}`);
    cb.checked=set.has(id);
    cb.onchange=()=>{cb.checked?set.add(id):set.delete(id);bulkRefreshToolbarV40(kind);};
  });
}
function installBulkUiV40(kind,listId,rowSelector){
  const list=document.getElementById(listId);if(!list)return;
  document.querySelectorAll(`.bulk-selection-toolbar[data-kind="${kind}"]`).forEach(x=>x.remove());
  const rows=bulkVisibleRecordsV40(kind);if(!rows.length){list.querySelectorAll('.bulk-record-select').forEach(x=>x.remove());return;}
  const ids=rows.map(x=>String(x.id)), set=bulkSelectionsV40[kind];
  Array.from(set).forEach(id=>{if(!ids.includes(id))set.delete(id);});
  const bar=document.createElement('div');bar.className='bulk-selection-toolbar';bar.dataset.kind=kind;
  bar.innerHTML=`<label><input type="checkbox" class="bulk-select-all"> Select All</label><label><input type="checkbox" class="bulk-unselect-all"> Unselect All</label><span class="bulk-count"></span><button type="button" class="bulk-delete-btn">Delete Selected</button>`;
  list.parentNode.insertBefore(bar,list);
  const syncChecks=()=>syncBulkRowChecksV40(kind,list,rowSelector,rows,set);
  bar.querySelector('.bulk-select-all').addEventListener('change',e=>{if(e.target.checked)ids.forEach(id=>set.add(id));else ids.forEach(id=>set.delete(id));syncChecks();bulkRefreshToolbarV40(kind);});
  bar.querySelector('.bulk-unselect-all').addEventListener('change',e=>{if(e.target.checked)ids.forEach(id=>set.delete(id));syncChecks();bulkRefreshToolbarV40(kind);});
  bar.querySelector('.bulk-delete-btn').addEventListener('click',()=>bulkDeleteV40(kind));
  syncChecks();
  bulkRefreshToolbarV40(kind);
}
function classDepsV40(id){
  const st=DB.get(KEYS.students,[]).filter(x=>String(x.classId)===String(id)).length;
  const count=field=>Object.entries(DB.get(KEYS[field],{})).filter(([key,value])=>key.startsWith(id+'__')&&classRecordHasSavedDataV40(field,value)).length;
  const g=count('grades'),a=count('attendance'),r=count('remarks');return {st,g,a,r,total:st+g+a+r};
}
function classRecordHasSavedDataV40(field,record){
  // Opening a term/date or removing its last pupil can leave an empty bucket.
  // Zero scores and false legacy attendance values are still saved data.
  const entries=field==='attendance'&&record&&typeof record==='object'&&Object.hasOwn(record,'entries')?record.entries:record;
  const hasValue=value=>{
    if(value===null||value===undefined)return false;
    if(typeof value==='string')return value.trim()!=='';
    if(typeof value==='object')return Object.values(value).some(hasValue);
    return true;
  };
  return hasValue(entries);
}
function classDeleteDependencyMessageV40(id,deps){
  const name=DB.get(KEYS.classes,[]).find(x=>String(x.id)===String(id))?.name||id;
  const labels=[['st','pupil(s)'],['g','grade record(s)'],['a','attendance record(s)'],['r','remarks record(s)']];
  const details=labels.filter(([key])=>deps[key]>0).map(([key,label])=>deps[key]+' '+label).join(', ');
  return 'Safe Delete blocked: '+name+' still has '+details+'. Check older terms/years too. No records were deleted.';
}
function removeEmptyClassRecordsLocalV40(ids){
  for(const field of ['grades','attendance','remarks']){
    const records=DB.get(KEYS[field],{}),removed=[];
    for(const [key,value]of Object.entries(records)){
      if(ids.some(id=>key.startsWith(id+'__'))&&!classRecordHasSavedDataV40(field,value)){
        delete records[key];removed.push(key);
      }
    }
    if(removed.length){DB.set(KEYS[field],records,{skipCloudSync:true});clearSyncDirty(KEYS[field],removed);}
  }
}
function subjectGradeRefHasScoreV40(entry){
  if(!entry || typeof entry!=='object')return false;
  const hasPart=value=>{
    if(value===undefined || value===null)return false;
    if(typeof value==='string' && value.trim()==='')return false;
    return Number.isFinite(Number(value));
  };
  return hasPart(entry.c) || hasPart(entry.e);
}
function subjectGradeReferencesV40(ids){
  const wanted=new Set((ids||[]).map(String)),refs=[];
  const classes=new Map(DB.get(KEYS.classes,[]).map(c=>[String(c.id),c.name||c.id]));
  const students=new Map(DB.get(KEYS.students,[]).map(s=>[String(s.id),s.name||s.id]));
  Object.entries(DB.get(KEYS.grades,{})).forEach(([key,record])=>{
    const parts=String(key).split('__'),classId=parts[0]||'',term=parts[1]||'',year=parts.slice(2).join('__')||'';
    Object.entries(record||{}).forEach(([studentId,student])=>{
      wanted.forEach(subjectId=>{
        if(student && subjectGradeRefHasScoreV40(student[subjectId]))refs.push({key,classId,term,year,studentId,subjectId,className:classes.get(String(classId))||classId,studentName:students.get(String(studentId))||studentId});
      });
    });
  });
  return refs;
}
function subjectDepsV40(id){const refs=subjectGradeReferencesV40([id]);return{g:refs.length,total:refs.length};}
function removeSubjectGradeRefsLocalV40(ids){
  const wanted=new Set((ids||[]).map(String)),grades=DB.get(KEYS.grades,{}),changedKeys=[];let removed=0;
  Object.entries(grades).forEach(([key,record])=>{
    if(!record||typeof record!=='object')return;
    let changed=false;
    Object.keys(record).forEach(studentId=>{
      const student=record[studentId];if(!student||typeof student!=='object')return;
      wanted.forEach(id=>{if(Object.hasOwn(student,id)){delete student[id];removed++;changed=true;}});
      if(!Object.keys(student).length){delete record[studentId];changed=true;}
    });
    if(changed)changedKeys.push(key);
  });
  if(changedKeys.length){DB.set(KEYS.grades,grades,{skipCloudSync:true});clearSyncDirty(KEYS.grades,changedKeys);}
  return {removed,changedKeys};
}
function pruneEmptySubjectGradeRefsV40(ids){
  const wanted=new Set((ids||[]).map(String));
  const grades=DB.get(KEYS.grades,{});
  let changed=false;
  Object.values(grades).forEach(record=>{
    if(!record||typeof record!=='object')return;
    Object.keys(record).forEach(studentId=>{
      const student=record[studentId];
      if(!student||typeof student!=='object')return;
      wanted.forEach(id=>{
        if(Object.hasOwn(student,id) && !subjectGradeRefHasScoreV40(student[id])){
          delete student[id];
          changed=true;
        }
      });
      if(!Object.keys(student).length){
        delete record[studentId];
        changed=true;
      }
    });
  });
  if(changed)DB.set(KEYS.grades,grades);
  return changed;
}
function removeStudentRelatedRecordsV40(ids){
  for(const field of ['grades','attendance','remarks']){
    const records=DB.get(KEYS[field],{});let changed=false;
    Object.values(records).forEach(record=>{
      if(!record || typeof record!=='object')return;
      const entries=field==='attendance' && record.entries ? record.entries : record;
      ids.forEach(id=>{if(Object.hasOwn(entries,id)){delete entries[id];changed=true;}});
    });
    if(changed)DB.set(KEYS[field],records);
  }
}
async function checkCloudDeletionDependenciesV40(kind,ids){
  if(kind!=='classes' && kind!=='subjects')return;
  if(kind==='subjects'){
    const snap=await schoolRef().collection('grades').get({source:'server'});
    if(snap.docs.some(doc=>Object.values(doc.data().entries||{}).some(student=>student && ids.some(id=>subjectGradeRefHasScoreV40(student[id])))))throw new Error('Safe Delete blocked: a selected subject still has saved grades.');
  }else{
    for(const id of ids){
      const fields=['students','grades','attendance','remarks'];
      const snaps=await Promise.all(fields.map(field=>{
        const query=schoolRef().collection(field).where('classId','==',id);
        // Read every academic bucket: an empty first result must not hide a
        // later real record. One pupil alone is sufficient to block deletion.
        return (field==='students'?query.limit(1):query).get({source:'server'});
      }));
      const deps={st:snaps[0].empty?0:1,g:0,a:0,r:0};
      for(let i=1;i<fields.length;i++){
        const snap=snaps[i];
        if(!Array.isArray(snap.docs))throw new Error('Could not verify all class records. Refresh and try again.');
        const count=snap.docs.filter(doc=>{
          const record=doc.data();
          // Missing or malformed entries fail closed; only proven empty
          // cloud containers are ignored. Metadata is not pupil data.
          return !record||!Object.hasOwn(record,'entries')||!record.entries||typeof record.entries!=='object'||classRecordHasSavedDataV40(fields[i],record.entries);
        }).length;
        deps[['g','a','r'][i-1]]=count;
      }
      if(deps.st+deps.g+deps.a+deps.r)throw new Error(classDeleteDependencyMessageV40(id,deps));
    }
  }
}
let deletionBusyV40=false;
async function bulkDeleteV40(kind){return deleteRecordsV40(kind,Array.from(bulkSelectionsV40[kind]));}
async function deleteRecordsV40(kind,selectedIds){
  if(deletionBusyV40 || !Object.hasOwn(bulkSelectionsV40,kind))return;
  const ids=[...new Set(selectedIds.map(String))];if(!ids.length)return;
  if(kind!=='students'&&!isHeadTeacher()){alert('Only the Head Teacher can delete these records.');return;}
  if(kind==='students'){
    const chosen=DB.get(KEYS.students,[]).filter(x=>ids.includes(String(x.id)));
    if(chosen.length!==ids.length){alert('The student list has changed. Refresh the list before deleting.');return;}
    if(chosen.some(x=>!requireClassAccess(x.classId)))return;
  }
  if(kind==='classes'){
    const blocked=ids.map(id=>({id,deps:classDepsV40(id)})).filter(item=>item.deps.total);
    if(blocked.length){alert(blocked.map(item=>classDeleteDependencyMessageV40(item.id,item.deps)).join('\n'));return;}
  }
  let cascadeSubjectGrades=false,subjectRefs=[];
  if(kind==='subjects'){
    subjectRefs=subjectGradeReferencesV40(ids);
    if(subjectRefs.length){
      const locations=Array.from(new Set(subjectRefs.map(ref=>[ref.className,ref.term,ref.year].filter(Boolean).join(' · ')))).slice(0,5);
      const extra=locations.length?`\n\nFound in:\n• ${locations.join('\n• ')}${subjectRefs.length>locations.length?'\n• …':''}`:'';
      const ok=confirm(`This subject still has ${subjectRefs.length} saved score reference${subjectRefs.length===1?'':'s'}, including possible older terms/years.${extra}\n\nDelete the subject AND permanently remove those linked scores?\n\nA local recovery snapshot will be saved first. Cancel to keep the grades.`);
      if(!ok)return;
      if(!backupLocalSchoolData('before-subject-grade-cascade-delete')){alert('Deletion stopped because the recovery snapshot could not be saved on this device.');return;}
      cascadeSubjectGrades=true;
    }
  }
  // A single batch is atomic; never report a partial multi-batch delete as a failure.
  if(ids.length>220){alert('Select at most 220 records per deletion.');return;}
  const detail=kind==='students'?'Their grades, attendance entries and remarks will also be removed.':kind==='staff'?'Class and Head Teacher signature assignments will be cleared. Historical staff attendance is retained. Unlink any teacher account in Manage Teachers before deleting its Staff record.':'Only records without linked academic data can be deleted.';
  if(!cascadeSubjectGrades && !confirm(`Delete ${ids.length} ${kind} record(s)?\n\n${detail}\n\nThis action cannot be undone.`))return;
  const token=sessionGeneration,userId=currentUid,schoolId=currentSchoolId;
  let cloudDeleted=false;deletionBusyV40=true;
  try{
    if(FIREBASE_ENABLED&&currentSchoolId){
      if(navigator.onLine===false || offlineAuthenticatedMode)throw new Error('Reconnect before deleting school records.');
      if(cloudHydrationInProgress||!sessionDataReady)throw new Error('School data is still synchronizing.');
      if(kind==='subjects'&&cascadeSubjectGrades){
        const bases=Object.fromEntries(ids.map(id=>[id,stripImagesForCloud('subjects',DB.get(KEYS.subjects,[]).find(item=>String(item.id)===id))]));
        const cascadeResult=await safetyCall('deleteSubjectsWithGrades',{subjectIds:ids,bases,expectedSchoolId:currentSchoolId});
        if(cascadeResult&&Array.isArray(cascadeResult.deletions))rememberDeletions(cascadeResult.deletions);
      }else{
        await checkCloudDeletionDependenciesV40(kind,ids);
        if(!isCurrentSession(token,userId,schoolId))return;
        const records=DB.get(KEYS[kind],[]),bases=Object.fromEntries(ids.map(id=>[id,stripImagesForCloud(kind,records.find(item=>String(item.id)===id))]));
        const result=await safetyCall('deleteSchoolEntities',{field:kind,bases,expectedSchoolId:currentSchoolId});
        if(result&&Array.isArray(result.deletions))rememberDeletions(result.deletions);
      }
      cloudDeleted=true;
      if(!isCurrentSession(token,userId,schoolId))return;
    }
    // Use the same cleanup for individual and selected-record deletion.
    if(kind==='students')removeStudentRelatedRecordsV40(ids);
    if(kind==='classes')removeEmptyClassRecordsLocalV40(ids);
    if(kind==='staff'){
      const classes=DB.get(KEYS.classes,[]);let changed=false;
      classes.forEach(c=>{if(ids.includes(String(c.classTeacherId))){c.classTeacherId='';changed=true;}});
      if(changed)DB.set(KEYS.classes,classes);
      const settings=DB.get(KEYS.settings,{});
      if(ids.includes(String(settings.headTeacherId))){settings.headTeacherId='';DB.set(KEYS.settings,settings);}
    }
    const remaining=DB.get(KEYS[kind],[]).filter(x=>!ids.includes(String(x.id)));
    if(kind==='subjects'){
      remaining.forEach((x,i)=>{x.order=i;});
      if(cascadeSubjectGrades)removeSubjectGradeRefsLocalV40(ids);
      else pruneEmptySubjectGradeRefsV40(ids);
    }
    DB.set(KEYS[kind],remaining,{skipCloudSync:true});
    if(kind==='classes'){
      clearSyncDirty(KEYS.classes,ids);
      // Retire mirrored empty-container jobs after confirmed deletion rather
      // than repeatedly trying to upload them to a deleted class.
      if(typeof stagePendingWorkerSync==='function')stagePendingWorkerSync().catch(error=>console.warn('Background queue cleanup will retry on reopening:',error));
    }
    auditAction('delete',kind,ids.length===1?ids[0]:'bulk',`Deleted ${ids.length} ${kind} record(s)`);
    ids.forEach(id=>bulkSelectionsV40[kind].delete(id));
    if(kind==='students'){renderStudents();renderClasses();}else if(kind==='staff'){renderStaff();renderClasses();}else if(kind==='classes'){renderClasses();renderStudentClassSelect();}else renderSubjects();
  }catch(error){
    alert((cloudDeleted?'The selected records were deleted from the cloud, but local cleanup needs attention. Keep this device’s data and retry Sync Now.':'Deletion did not complete. Your local records have been kept.')+'\n\n'+(error.message||error));
  }finally{deletionBusyV40=false;}
}
const _renderClassesBulkV40=renderClasses;renderClasses=function(){_renderClassesBulkV40();setTimeout(()=>installBulkUiV40('classes','classList','li'),0);};
const _renderStudentsBulkV40=renderStudents;renderStudents=function(){_renderStudentsBulkV40();setTimeout(()=>installBulkUiV40('students','studentList','li'),0);};
const _renderSubjectsBulkV40=renderSubjects;renderSubjects=function(){_renderSubjectsBulkV40();setTimeout(()=>installBulkUiV40('subjects','subjectList','li.subject-sort-item'),0);};
const _renderStaffBulkV40=renderStaff;renderStaff=function(){_renderStaffBulkV40();setTimeout(()=>installBulkUiV40('staff','staffList','.staff-editor-list > li'),0);};
setTimeout(()=>{try{renderClasses();renderStudents();renderSubjects();renderStaff();}catch(e){console.warn('Bulk selection initial render:',e);}},0);

document.getElementById('syncStatusBtn')?.addEventListener('click', () => document.getElementById('profileSyncCenterBtn')?.click());

/* Collapse add forms without discarding entered values or submitting a save. */
function closeSchoolHubAddForm(formId,toggleId){
 const form=document.getElementById(formId),toggle=document.getElementById(toggleId);
 if(!form||!toggle)return;
 form.classList.add('hidden');toggle.textContent='Expand';toggle.setAttribute('aria-expanded','false');if(toggle.getAttribute?.('aria-label'))toggle.setAttribute('aria-label','Expand '+(['bulkStudentForm','staffBulkAddSection'].includes(formId)?'Bulk add':['studentExcelForm','staffExcelForm'].includes(formId)?'Excel template':formId==='addStaffForm'?'Add Staff':'Add Student'));toggle.focus();
}
document.querySelectorAll('[data-close-form]').forEach(button=>button.addEventListener('click',()=>closeSchoolHubAddForm(button.dataset.closeForm,button.dataset.formToggle)));
