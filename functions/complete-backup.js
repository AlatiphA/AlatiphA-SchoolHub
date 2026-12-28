'use strict';
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const FORMAT = 'schoolhub-school-backup-v1';
const MAX_ARCHIVE = 96 * 1024 * 1024;
const MAX_JSON = 256 * 1024 * 1024;
const PROTECTED_COLLECTIONS = new Set(['billing', 'billingTransactions', 'billingUsage', 'mailConfig', 'identityEmails', 'parentPortalInvites', 'backupRestores']);
const TRANSIENT_ADMISSIONS = new Set(['admissionRequests', 'admissionReferences', 'admissionAudit', 'admissionRateLimits']);
const EXCLUDED_COLLECTIONS = new Set([...PROTECTED_COLLECTIONS, ...TRANSIENT_ADMISSIONS]);
const CORE_COLLECTIONS = new Set(['classes', 'subjects', 'students', 'staff', 'grades', 'attendance', 'teacherAttendance', 'schoolCalendar', 'remarks']);
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const validDocSegment = value => typeof value === 'string' && value.length > 0 && value.length <= 1500 && value !== '.' && value !== '..' && !/[\x00-\x1f/]/.test(value);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const stable = value => JSON.stringify(value, (_, item) => item && !Array.isArray(item) && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const archivePath = (schoolId, backupId) => `schools/${schoolId}/backups/${backupId}.json.gz`;

function pack(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { $schoolhubType: 'bytes', value: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return { $schoolhubType: 'date', value: value.toISOString() };
  if (typeof value.toDate === 'function' && Number.isInteger(value.seconds) && Number.isInteger(value.nanoseconds)) return { $schoolhubType: 'timestamp', seconds: value.seconds, nanoseconds: value.nanoseconds };
  if (typeof value.latitude === 'number' && typeof value.longitude === 'number' && value.constructor?.name === 'GeoPoint') return { $schoolhubType: 'geopoint', latitude: value.latitude, longitude: value.longitude };
  if (typeof value.path === 'string' && value.firestore && value.constructor?.name === 'DocumentReference') return { $schoolhubType: 'reference', path: value.path };
  if (Array.isArray(value)) return value.map(pack);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, pack(item)]));
}

function unpack(value, db, admin) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => unpack(item, db, admin));
  if (value.$schoolhubType === 'bytes') return Buffer.from(value.value, 'base64');
  if (value.$schoolhubType === 'date') return new Date(value.value);
  if (value.$schoolhubType === 'timestamp') return new admin.firestore.Timestamp(value.seconds, value.nanoseconds);
  if (value.$schoolhubType === 'geopoint') return new admin.firestore.GeoPoint(value.latitude, value.longitude);
  if (value.$schoolhubType === 'reference') return db.doc(value.path);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpack(item, db, admin)]));
}

function validateArchive(archive, schoolId) {
  if (!archive || archive.format !== FORMAT || archive.schoolId !== schoolId || !Array.isArray(archive.documents) || !Array.isArray(archive.files) || !archive.rootProfile || typeof archive.rootProfile !== 'object' || Array.isArray(archive.rootProfile)) throw Error('This is not a complete backup for this school.');
  const prefix = `schools/${schoolId}/`, seenDocs = new Set(), seenFiles = new Set();
  for (const item of archive.documents) {
    const parts = String(item.path || '').split('/');
    if (parts.length < 2 || parts.length % 2 || parts.some(part => !validDocSegment(part)) || parts.some((part, index) => index % 2 === 0 && PROTECTED_COLLECTIONS.has(part)) || seenDocs.has(item.path) || !item.data || typeof item.data !== 'object' || Array.isArray(item.data)) throw Error('Backup contains an invalid or duplicate school record.');
    seenDocs.add(item.path);
  }
  for (const item of archive.files) {
    if (typeof item.path !== 'string' || !item.path.startsWith(prefix) || item.path.includes('/backups/') || item.path.includes('/backup-uploads/') || item.path.split('/').some(part => !part || part === '.' || part === '..') || /[\x00-\x1f]/.test(item.path) || seenFiles.has(item.path) || typeof item.base64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.base64)) throw Error('Backup contains an invalid or duplicate school file.');
    seenFiles.add(item.path);
  }
  // Keep accepted applications in school backups, but never restore submitted
  // or rejected applications from an older archive after their retention period.
  const accepted = new Set(archive.documents.filter(item => /^admissionApplications\/[^/]+$/.test(item.path)
    && item.data.status === 'accepted').map(item => item.path.split('/')[1]));
  return { ...archive,
    documents: archive.documents.filter(item => {
      const parts = item.path.split('/');
      return !parts.some((part, index) => index % 2 === 0 && TRANSIENT_ADMISSIONS.has(part))
        && (parts[0] !== 'admissionApplications' || accepted.has(parts[1]));
    }),
    files: archive.files.filter(item => {
      const suffix = item.path.slice(prefix.length).split('/');
      return suffix[0] !== 'admission-documents' || accepted.has(suffix[1]);
    }) };
}

function register({ onCall, onRequest, HttpsError, db, admin }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const callable = fn => onCall({ region: 'us-central1', invoker: 'public', timeoutSeconds: 540, memory: '2GiB' }, fn);
  const bucket = () => admin.storage().bucket();
  async function authorize(uid, schoolId) {
    if (!uid) fail('unauthenticated', 'Sign in first.');
    if (!validId(schoolId)) fail('invalid-argument', 'Choose a valid school.');
    const user = (await db.collection('users').doc(uid).get()).data();
    if (!user || user.status !== 'active' || user.role !== 'headteacher' || user.schoolId !== schoolId) fail('permission-denied', 'Only the active Head Teacher can back up or restore this school.');
    if (['suspended', 'disabled'].includes(user.ownerAccess?.status)) fail('permission-denied', 'Account access is restricted.');
    const administration = (await db.collection('schoolAdministration').doc(schoolId).get()).data();
    if (['suspended', 'disabled'].includes(administration?.accessStatus) || ['deleting', 'deleted'].includes(administration?.state)) fail('permission-denied', 'School access is restricted.');
    const school = db.collection('schools').doc(schoolId);
    if (!(await school.get()).exists) fail('not-found', 'School record missing.');
    return school;
  }
  async function collect(school, schoolId) {
    const documents = [], files = [], accepted = new Set(), root = await school.get();
    if (!root.exists) fail('not-found', 'School record missing.');
    const started = Date.now();
    let frontier = [{ ref: school, relative: '' }];
    while (frontier.length) {
      const next = [];
      for (let index = 0; index < frontier.length; index += 8) {
        await Promise.all(frontier.slice(index, index + 8).map(async ({ ref, relative }) => {
          const collections = await ref.listCollections();
          for (const collection of collections) {
            if (EXCLUDED_COLLECTIONS.has(collection.id)) continue;
            const snap = await collection.get();
            for (const doc of snap.docs) {
              if (collection.id === 'admissionApplications' && doc.data()?.status !== 'accepted') continue;
              const path = relative + collection.id + '/' + doc.id;
              if (collection.id === 'admissionApplications') accepted.add(doc.id);
              documents.push({ path, data: pack(doc.data()) });
              next.push({ ref: doc.ref, relative: path + '/' });
            }
          }
        }));
      }
      frontier = next;
    }
    console.info('School archive records collected', { count: documents.length, elapsedMs: Date.now() - started });
    const [objects] = await bucket().getFiles({ prefix: `schools/${schoolId}/` });
    const admissionPrefix = `schools/${schoolId}/admission-documents/`;
    const included = objects.filter(object => !object.name.includes('/backups/') && !object.name.includes('/backup-uploads/')
      && (!object.name.startsWith(admissionPrefix) || accepted.has(object.name.slice(admissionPrefix.length).split('/')[0])));
    for (let index = 0; index < included.length; index += 4) {
      const batch = await Promise.all(included.slice(index, index + 4).map(async object => {
        const [bytes] = await object.download();
        return { path: object.name, contentType: object.metadata?.contentType || 'application/octet-stream', base64: bytes.toString('base64') };
      }));
      files.push(...batch);
    }
    console.info('School archive files collected', { count: files.length, elapsedMs: Date.now() - started });
    return { format: FORMAT, schoolId, exportedAt: new Date().toISOString(), rootProfile: pack(root.data().profile || {}), documents, files, exclusions: ['Firebase Authentication accounts and passwords', 'mail connection secrets', 'platform billing and credits', 'unclaimed parent invitations', 'non-accepted admissions applications and documents'] };
  }
  async function create(school, schoolId) {
    const archive = await collect(school, schoolId);
    const json = Buffer.from(JSON.stringify(archive));
    if (json.length > MAX_JSON) fail('resource-exhausted', 'This school exceeds the current backup size limit. No partial backup was saved.');
    const zipped = zlib.gzipSync(json);
    if (zipped.length > MAX_ARCHIVE) fail('resource-exhausted', 'This school exceeds the current compressed backup size limit. No partial backup was saved.');
    const backupId = crypto.randomUUID();
    await bucket().file(archivePath(schoolId, backupId)).save(zipped, { contentType: 'application/gzip', resumable: false, metadata: { cacheControl: 'private, no-store' } });
    console.info('School archive prepared', { documentCount: archive.documents.length, fileCount: archive.files.length, bytes: zipped.length });
    return { backupId, documentCount: archive.documents.length, fileCount: archive.files.length, bytes: zipped.length, exportedAt: archive.exportedAt };
  }
  function sourcePath(schoolId, uid, data) {
    if (validId(data.backupId)) return archivePath(schoolId, data.backupId);
    if (validId(data.uploadId)) return `schools/${schoolId}/backup-uploads/${uid}_${data.uploadId}.json.gz`;
    fail('invalid-argument', 'Choose a backup file or saved backup.');
  }
  async function load(schoolId, path) {
    const file = bucket().file(path), [meta] = await file.getMetadata();
    if (Number(meta.size) > MAX_ARCHIVE) fail('resource-exhausted', 'Backup file is too large.');
    const [zipped] = await file.download();
    let json, archive;
    try { json = zlib.gunzipSync(zipped, { maxOutputLength: MAX_JSON }); archive = JSON.parse(json); validateArchive(archive, schoolId); }
    catch (_) { fail('invalid-argument', 'Backup file is damaged or belongs to another school.'); }
    return { archive, hash: digest(zipped) };
  }
  async function plan(school, archive) {
    const missing = [], different = [], same = [], blocked = [], missingFiles = [], presentFiles = [], states = [];
    const backedUpTombstones = new Set(archive.documents.filter(item => item.path.startsWith('deletedRecords/')).map(item => item.path.slice('deletedRecords/'.length)));
    for (const item of archive.documents) {
      const ref = db.doc(school.path + '/' + item.path);
      const current = await ref.get();
      const key = item.path.replace('/', '__');
      const tombstone = !current.exists && CORE_COLLECTIONS.has(item.path.split('/')[0]) ? await school.collection('deletedRecords').doc(key).get() : null;
      const state = current.exists ? (stable(pack(current.data())) === stable(item.data) ? 'same' : 'different') : tombstone?.exists || backedUpTombstones.has(key) ? 'blocked' : 'missing';
      states.push([item.path, state, current.updateTime?.toMillis?.() || 0]);
      ({ missing, different, same, blocked })[state].push(item.path);
    }
    for (const item of archive.files) {
      const [exists] = await bucket().file(item.path).exists();
      (exists ? presentFiles : missingFiles).push(item.path);
      states.push([item.path, exists ? 'present' : 'missing']);
    }
    const currentProfile = (await school.get()).data()?.profile || {};
    const missingProfileFields = Object.keys(archive.rootProfile).filter(key => !Object.hasOwn(currentProfile, key));
    states.push(['profile', stable(pack(currentProfile))]);
    return { missing, different, same, blocked, missingFiles, presentFiles, missingProfileFields, fingerprint: digest(JSON.stringify(states)) };
  }
  const createCompleteSchoolBackup = callable(async request => {
    const schoolId = request.data?.expectedSchoolId, school = await authorize(request.auth?.uid, schoolId);
    return create(school, schoolId);
  });
  const previewCompleteSchoolRestore = callable(async request => {
    const schoolId = request.data?.expectedSchoolId, school = await authorize(request.auth?.uid, schoolId);
    const { archive, hash } = await load(schoolId, sourcePath(schoolId, request.auth.uid, request.data || {}));
    const result = await plan(school, archive);
    return { archiveHash: hash, liveFingerprint: result.fingerprint, exportedAt: archive.exportedAt, documentCount: archive.documents.length, fileCount: archive.files.length, missing: result.missing.length, different: result.different.length, blocked: result.blocked.length, missingFiles: result.missingFiles.length, presentFiles: result.presentFiles.length, missingProfileFields: result.missingProfileFields, examples: { missing: result.missing.slice(0, 10), different: result.different.slice(0, 10), blocked: result.blocked.slice(0, 10) }, exclusions: archive.exclusions };
  });
  const restoreMissingSchoolRecords = callable(async request => {
    const data = request.data || {}, schoolId = data.expectedSchoolId, school = await authorize(request.auth?.uid, schoolId);
    if (data.confirmSchoolId !== schoolId || !/^[a-f0-9]{64}$/.test(data.archiveHash || '') || !/^[a-f0-9]{64}$/.test(data.liveFingerprint || '')) fail('invalid-argument', 'Preview and confirm this school backup first.');
    const { archive, hash } = await load(schoolId, sourcePath(schoolId, request.auth.uid, data));
    const review = await plan(school, archive);
    if (hash !== data.archiveHash || review.fingerprint !== data.liveFingerprint) fail('aborted', 'Cloud records changed since the preview. Review the backup again before restoring.');
    let filesRestored = 0, recordsRestored = 0;
    for (const path of review.missingFiles) {
      const item = archive.files.find(file => file.path === path);
      await bucket().file(path).save(Buffer.from(item.base64, 'base64'), { contentType: item.contentType, resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
      filesRestored++;
    }
    for (const path of review.missing) {
      const item = archive.documents.find(doc => doc.path === path);
      await db.doc(school.path + '/' + path).create(unpack(item.data, db, admin));
      recordsRestored++;
    }
    if (review.missingProfileFields.length) {
      const profile = Object.fromEntries(review.missingProfileFields.map(key => [key, unpack(archive.rootProfile[key], db, admin)]));
      await school.set({ profile }, { merge: true });
    }
    await school.collection('backupRestores').doc(crypto.randomUUID()).set({ backupHash: hash, actorUid: request.auth.uid, at: admin.firestore.FieldValue.serverTimestamp(), recordsRestored, filesRestored, differentLeftUntouched: review.different.length, blockedTombstones: review.blocked.length });
    if (validId(data.uploadId)) await bucket().file(sourcePath(schoolId, request.auth.uid, data)).delete({ ignoreNotFound: true }).catch(() => {});
    return { recordsRestored, filesRestored, differentLeftUntouched: review.different.length, blockedTombstones: review.blocked.length, profileFieldsRestored: review.missingProfileFields.length };
  });
  const downloadCompleteSchoolBackup = onRequest({ region: 'us-central1', invoker: 'public', cors: [/^https:\/\/alatipha-schoolhub\.web\.app$/, /^https:\/\/alatipha\.github\.io$/, /^http:\/\/localhost(?::\d+)?$/], timeoutSeconds: 120 }, async (req, res) => {
    try {
      if (req.method !== 'GET') { res.status(405).end(); return; }
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const decoded = await admin.auth().verifyIdToken(token);
      const schoolId = String(req.query.schoolId || ''), backupId = String(req.query.backupId || '');
      await authorize(decoded.uid, schoolId);
      if (!validId(backupId)) { res.status(400).end(); return; }
      res.set('Content-Type', 'application/gzip');
      res.set('Content-Disposition', `attachment; filename="schoolhub-${schoolId}-${backupId}.json.gz"`);
      res.set('Cache-Control', 'private, no-store');
      bucket().file(archivePath(schoolId, backupId)).createReadStream().on('error', () => { if (!res.headersSent) res.status(404); res.end(); }).pipe(res);
    } catch (_) { res.status(403).end('School backup access denied.'); }
  });
  return { createCompleteSchoolBackup, previewCompleteSchoolRestore, restoreMissingSchoolRecords, downloadCompleteSchoolBackup };
}

module.exports = { register, validateArchive, pack, unpack, FORMAT, EXCLUDED_COLLECTIONS };
