'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const { register, validateArchive, pack, unpack, FORMAT } = require('./complete-backup');

const sample = () => ({
  format: FORMAT, schoolId: 'school1', exportedAt: '2026-12-01T00:00:00.000Z', rootProfile: { schoolName: 'Test School' },
  documents: [
    { path: 'students/p1', data: { name: 'Old name' } },
    { path: 'students/p2', data: { name: 'Existing name' } },
    { path: 'fees/charge1', data: { amount: 50 } },
    { path: 'deletedRecords/students__p3', data: { collection: 'students', id: 'p3' } },
    { path: 'students/p3', data: { name: 'Deleted pupil' } }
  ],
  files: [{ path: 'schools/school1/images/photo.jpg', base64: Buffer.from('photo').toString('base64'), contentType: 'image/jpeg' }], exclusions: []
});

test('archive validation rejects wrong school, duplicates and server-only collections', () => {
  assert.equal(validateArchive(sample(), 'school1').documents.length, 5);
  assert.throws(() => validateArchive(sample(), 'other'), /not a complete backup/);
  const duplicate = sample(); duplicate.documents.push(duplicate.documents[0]);
  assert.throws(() => validateArchive(duplicate, 'school1'), /duplicate/);
  const secret = sample(); secret.documents.push({ path: 'mailConfig/private', data: {} });
  assert.throws(() => validateArchive(secret, 'school1'), /invalid/);
  const foreignFile = sample(); foreignFile.files[0].path = 'schools/other/images/photo.jpg';
  assert.throws(() => validateArchive(foreignFile, 'school1'), /invalid/);
  const oldAdmission = sample(); oldAdmission.documents.push({ path: 'admissionApplications/old', data: { status: 'rejected' } });
  assert.equal(validateArchive(oldAdmission, 'school1').documents.length, 5);
  const oldDocument = sample(); oldDocument.files[0].path = 'schools/school1/admission-documents/old/birth.pdf';
  assert.equal(validateArchive(oldDocument, 'school1').files.length, 0);
});

test('Firestore values survive archive packing', () => {
  const admin = { firestore: { Timestamp: class Timestamp { constructor(seconds, nanoseconds) { this.seconds = seconds; this.nanoseconds = nanoseconds; } toDate() { return new Date(this.seconds * 1000); } } } };
  const source = { date: new Date('2026-12-01T00:00:00Z'), bytes: Buffer.from([0, 1, 255]), time: new admin.firestore.Timestamp(4, 5) };
  const result = unpack(pack(source), {}, admin);
  assert.equal(result.date.toISOString(), source.date.toISOString());
  assert.deepEqual(result.bytes, source.bytes);
  assert.deepEqual(result.time, source.time);
});

function fixture() {
  const records = new Map([
    ['users/head1', { role: 'headteacher', status: 'active', schoolId: 'school1' }],
    ['schools/school1', { profile: { schoolName: 'Current School' } }],
    ['schools/school1/students/p2', { name: 'Newer name' }]
  ]);
  const uploadPath = 'schools/school1/backup-uploads/head1_upload1.json.gz';
  const files = new Map([[uploadPath, zlib.gzipSync(JSON.stringify(sample()))]]);
  const ref = path => ({
    path,
    get: async () => ({ exists: records.has(path), data: () => records.get(path) }),
    listCollections: async () => [...new Set([...records.keys()].filter(key => key.startsWith(path + '/')).map(key => key.slice(path.length + 1).split('/')[0]))].map(id => ({ id, get: async () => ({ docs: [...records.keys()].filter(key => key.startsWith(path + '/' + id + '/') && key.slice((path + '/' + id + '/').length).split('/').length === 1).map(key => ({ id: key.split('/').at(-1), data: () => records.get(key), ref: ref(key) })) }) })),
    create: async data => { if (records.has(path)) throw Error('already exists'); records.set(path, data); },
    set: async (data, options) => {
      const old = records.get(path) || {};
      records.set(path, options?.merge ? { ...old, ...data, ...(data.profile ? { profile: { ...old.profile, ...data.profile } } : {}) } : data);
    },
    collection: name => ({ doc: id => ref(path + '/' + name + '/' + id) })
  });
  const db = { collection: name => ({ doc: id => ref(name + '/' + id) }), doc: ref };
  const bucket = { getFiles: async ({ prefix }) => [[...files.keys()].filter(path => path.startsWith(prefix)).map(path => ({ name: path, metadata: { contentType: 'application/octet-stream' }, download: async () => [files.get(path)] }))], file: path => ({
    getMetadata: async () => [{ size: files.get(path)?.length || 0 }],
    download: async () => { if (!files.has(path)) throw Error('missing file'); return [files.get(path)]; },
    exists: async () => [files.has(path)],
    save: async (bytes, options) => { if (options?.preconditionOpts?.ifGenerationMatch === 0 && files.has(path)) throw Error('precondition failed'); files.set(path, bytes); },
    delete: async () => { files.delete(path); }
  }) };
  const admin = { storage: () => ({ bucket: () => bucket }), firestore: { FieldValue: { serverTimestamp: () => 'server-time' } } };
  class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
  const handlers = register({ onCall: (_, handler) => handler, onRequest: (_, handler) => handler, HttpsError, db, admin });
  return { records, files, handlers, request: data => ({ auth: { uid: 'head1' }, data: { expectedSchoolId: 'school1', uploadId: 'upload1', ...data } }) };
}

test('restore adds missing records and files, leaving newer data and deleted pupils untouched', async () => {
  const f = fixture();
  const preview = await f.handlers.previewCompleteSchoolRestore(f.request());
  assert.equal(preview.missing, 3);
  assert.equal(preview.different, 1);
  assert.equal(preview.blocked, 1);
  assert.equal(preview.missingFiles, 1);
  const result = await f.handlers.restoreMissingSchoolRecords(f.request({ confirmSchoolId: 'school1', archiveHash: preview.archiveHash, liveFingerprint: preview.liveFingerprint }));
  assert.equal(result.recordsRestored, 3);
  assert.equal(result.filesRestored, 1);
  assert.deepEqual(f.records.get('schools/school1/students/p2'), { name: 'Newer name' });
  assert.equal(f.records.has('schools/school1/students/p3'), false);
  assert.equal(f.records.get('schools/school1/fees/charge1').amount, 50);
  assert.equal(f.files.get('schools/school1/images/photo.jpg').toString(), 'photo');
});

test('restore refuses changed cloud state after preview', async () => {
  const f = fixture();
  const preview = await f.handlers.previewCompleteSchoolRestore(f.request());
  f.records.set('schools/school1/students/p1', { name: 'Other device' });
  await assert.rejects(f.handlers.restoreMissingSchoolRecords(f.request({ confirmSchoolId: 'school1', archiveHash: preview.archiveHash, liveFingerprint: preview.liveFingerprint })), /changed since the preview/);
  assert.equal(f.records.has('schools/school1/fees/charge1'), false);
});

test('restore adds only missing Setup fields and keeps newer school profile values', async () => {
  const f = fixture();
  const archive = sample(); archive.rootProfile = { schoolName: 'Old School', motto: 'Learn well' };
  f.files.set('schools/school1/backup-uploads/head1_upload1.json.gz', zlib.gzipSync(JSON.stringify(archive)));
  const preview = await f.handlers.previewCompleteSchoolRestore(f.request());
  assert.deepEqual(preview.missingProfileFields, ['motto']);
  await f.handlers.restoreMissingSchoolRecords(f.request({ confirmSchoolId: 'school1', archiveHash: preview.archiveHash, liveFingerprint: preview.liveFingerprint }));
  assert.deepEqual(f.records.get('schools/school1').profile, { schoolName: 'Current School', motto: 'Learn well' });
});

test('teacher cannot preview a school archive', async () => {
  const f = fixture();
  f.records.set('users/head1', { role: 'teacher', status: 'active', schoolId: 'school1' });
  await assert.rejects(f.handlers.previewCompleteSchoolRestore(f.request()), /Only the active Head Teacher/);
});

test('cloud backup creates a downloadable compressed archive for the same school', async () => {
  const f = fixture();
  f.files.set('schools/school1/images/photo.jpg', Buffer.from('photo'));
  f.files.set('schools/school1/admission-documents/old/birth.pdf', Buffer.from('private'));
  f.records.set('schools/school1/admissionApplications/old', { child: { name: 'Private Applicant' } });
  f.records.set('schools/school1/admissionApplications/old/statusHistory/one', { to: 'rejected' });
  f.files.set('schools/school1/admission-documents/accepted/birth.pdf', Buffer.from('accepted'));
  f.records.set('schools/school1/admissionApplications/accepted', { status: 'accepted', child: { name: 'Accepted Applicant' } });
  const result = await f.handlers.createCompleteSchoolBackup(f.request());
  const bytes = f.files.get(`schools/school1/backups/${result.backupId}.json.gz`);
  const archive = JSON.parse(zlib.gunzipSync(bytes));
  assert.equal(archive.schoolId, 'school1');
  assert.ok(archive.documents.some(item => item.path === 'students/p2'));
  assert.ok(archive.files.some(item => item.path === 'schools/school1/images/photo.jpg'));
  assert.ok(archive.files.every(item => !item.path.includes('/backup-uploads/')));
  assert.ok(archive.files.every(item => !item.path.includes('/admission-documents/old/')));
  assert.ok(archive.files.some(item => item.path.includes('/admission-documents/accepted/')));
  assert.ok(archive.documents.every(item => !item.path.startsWith('admissionApplications/old')));
  assert.ok(archive.documents.some(item => item.path === 'admissionApplications/accepted'));
  assert.ok(archive.exclusions.includes('non-accepted admissions applications and documents'));
});
test('cloud backup collects a broad nested school without losing or duplicating records', async () => {
  const f = fixture();
  for (let index = 0; index < 60; index++) {
    f.records.set(`schools/school1/students/p${index + 10}`, { name: `Pupil ${index}` });
    f.records.set(`schools/school1/students/p${index + 10}/notes/one`, { text: `Note ${index}` });
  }
  f.records.set('schools/school1/mailConfig/private', { password: 'excluded' });
  const result = await f.handlers.createCompleteSchoolBackup(f.request());
  const archive = JSON.parse(zlib.gunzipSync(f.files.get(`schools/school1/backups/${result.backupId}.json.gz`)));
  const paths = archive.documents.map(item => item.path);
  assert.equal(new Set(paths).size, paths.length);
  assert.equal(paths.length, 121);
  assert(paths.includes('students/p10/notes/one'));
  assert(!paths.some(path => path.startsWith('mailConfig/')));
});
