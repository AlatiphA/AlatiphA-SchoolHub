'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { register } = require('./admissions-public');
const { classConfigId } = require('./admissions-foundation');

class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
const code = 'A'.repeat(32), year = '2026/2027', optionCode = classConfigId(year, 'c1');
function fixture() {
  const records = new Map([
    ['admissionPublicCodes/' + code, { schoolId: 's' }],
    ['schools/s', { profile: { schoolName: 'Synthetic School' } }],
    ['schools/s/admissionConfig/main', { publicCode: code, publicEnabled: true,
      academicYear: year, opensOn: '2026-08-01', closesOn: '2026-10-31',
      privacyNotice: 'School admissions privacy notice.', privacyVersion: '2026', publicInstructions: 'Complete the form.' }],
    ['schools/s/classes/c1', { name: 'Basic One' }],
    ['schools/s/admissionClasses/' + optionCode, { classId: 'c1', academicYear: year, accepting: true, capacity: 20 }],
    ['schools/other', { profile: { schoolName: 'Other school' } }]
  ]);
  const uploads = new Map();
  let failUploads = 0;
  const ref = path => ({ path, doc: id => ref(path + '/' + id), collection: name => ref(path + '/' + name),
    where: (field, op, value) => { const query = { get: async () => {
      const docs = [...records].filter(([key, data]) => key.startsWith(path + '/')
        && key.slice(path.length + 1).indexOf('/') === -1 && data[field] === value)
        .map(([key, data]) => ({ id: key.split('/').pop(), data: () => data }));
      return { size: docs.length, docs };
    }, limit: () => query }; return query; }, get: async () => snap(path) });
  const snap = path => ({ exists: records.has(path), data: () => records.get(path) });
  const db = { collection: ref, runTransaction: async fn => {
    const writes = [];
    const tx = { get: async item => item.path ? snap(item.path) : item.get(), create: (item, data) => writes.push(['create', item.path, data]),
      set: (item, data) => writes.push(['set', item.path, data]),
      update: (item, data) => writes.push(['update', item.path, data]) };
    const result = await fn(tx);
    for (const [kind, path] of writes) if (kind === 'create' && records.has(path)) throw Error('duplicate create');
    for (const [kind, path, data] of writes) records.set(path, kind === 'update' ? { ...records.get(path), ...data } : data);
    return result;
  } };
  const admin = { firestore: { FieldValue: { serverTimestamp: () => 'server-time' },
    Timestamp: { fromMillis: value => value } }, storage: () => ({ bucket: () => ({
    file: path => ({ getMetadata: async () => [{ size: uploads.get(path)?.bytes.length || 0 }],
      download: async () => [uploads.get(path)?.bytes || Buffer.alloc(0)],
      save: async (bytes, options) => {
      if (failUploads-- > 0) throw Error('temporary upload failure');
      uploads.set(path, { bytes, options });
    } })
  }) }) };
  const handlers = register({ onCall: (_options, fn) => fn, HttpsError, db, admin,
    now: () => Date.parse('2026-09-01T12:00:00Z') });
  const req = (data, ip = '203.0.113.1') => ({ data, rawRequest: { ip } });
  const application = {
    academicYear: year,
    child: { name: 'Synthetic Child', gender: 'F', dob: '2016-05-10' },
    guardian: { name: 'Synthetic Guardian', relationship: 'mother', phone: '0241234567', address: 'Synthetic address' },
    declaration: { accepted: true, privacyVersion: '2026' }
  };
  const submission = (requestId = 'request-safe-123456') => req({ code, optionCode, requestId, application });
  return { records, uploads, handlers, req, submission, failNextUpload: () => { failUploads = 1; } };
}

test('portal reveals only the open school, approved class and notice', async () => {
  const f = fixture();
  const result = await f.handlers.resolveAdmissionPortal(f.req({ code }));
  assert.equal(result.available, true);
  assert.equal(result.schoolName, 'Synthetic School');
  assert.deepEqual(result.classes, [{ optionCode, name: 'Basic One' }]);
  assert(!JSON.stringify(result).includes('schoolId'));
  assert.equal((await f.handlers.resolveAdmissionPortal(f.req({ code: 'B'.repeat(32) }))).available, false);
  f.records.get('schools/s/admissionConfig/main').publicEnabled = false;
  assert.equal((await f.handlers.resolveAdmissionPortal(f.req({ code }))).available, false);
});

test('one public portal lists every accepting class, excluding closed classes', async () => {
  const f = fixture();
  f.records.set('schools/s/classes/c2', { name: 'Basic Two' });
  f.records.set('schools/s/classes/c3', { name: 'Basic Three' });
  f.records.set('schools/s/admissionClasses/' + classConfigId(year, 'c2'),
    { classId: 'c2', academicYear: year, accepting: true, capacity: 20 });
  f.records.set('schools/s/admissionClasses/' + classConfigId(year, 'c3'),
    { classId: 'c3', academicYear: year, accepting: false, capacity: 20 });
  const result = await f.handlers.resolveAdmissionPortal(f.req({ code }));
  assert.deepEqual(result.classes, [
    { optionCode, name: 'Basic One' },
    { optionCode: classConfigId(year, 'c2'), name: 'Basic Two' }
  ]);
});

test('full classes are hidden and cannot receive new applications', async () => {
  const f = fixture(), config = f.records.get('schools/s/admissionClasses/' + optionCode);
  config.capacity = 3;
  for (let i = 0; i < 3; i++) f.records.set(`schools/s/students/p${i}`, { classId: 'c1', isActive: true });
  assert.equal((await f.handlers.resolveAdmissionPortal(f.req({ code }))).available, false);
  await assert.rejects(f.handlers.submitPublicAdmission(f.submission()), error => error.code === 'resource-exhausted');
  assert.equal([...f.records.keys()].filter(key => key.includes('/admissionApplications/')).length, 0);
  f.records.get('schools/s/students/p2').isActive = false;
  assert.equal((await f.handlers.resolveAdmissionPortal(f.req({ code }))).available, true);
  assert.equal((await f.handlers.submitPublicAdmission(f.submission())).submitted, true);
});

test('accepted applicants count toward capacity but ordinary submissions do not reserve places', async () => {
  const f = fixture(), config = f.records.get('schools/s/admissionClasses/' + optionCode);
  config.capacity = 2;
  f.records.set('schools/s/students/p1', { classId: 'c1', isActive: true });
  await f.handlers.submitPublicAdmission(f.submission());
  const first = [...f.records].find(([path]) => /^schools\/s\/admissionApplications\/[^/]+$/.test(path));
  assert.equal(first[1].status, 'submitted');
  f.records.set('schools/s/admissionApplications/accepted1', {
    classId: 'c1', academicYear: year, status: 'accepted' });
  await assert.rejects(f.handlers.submitPublicAdmission(f.submission('another-request-123456')),
    error => error.code === 'resource-exhausted');
  first[1].status = 'accepted'; first[1].studentId = 'p1';
  f.records.delete('schools/s/admissionApplications/accepted1');
  assert.equal((await f.handlers.submitPublicAdmission(f.submission('third-request-123456'))).submitted, true);
});

test('blank form branding uses curated public Profile fields and logo bytes only', async () => {
  const f = fixture(), profile = f.records.get('schools/s').profile;
  profile.address = 'School Road'; profile.phone = '0241234567'; profile.email = 'office@example.test';
  profile.logoStoragePath = 'schools/s/logos/school-logo';
  profile.privateNote = 'Never reveal';
  const logo = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  f.uploads.set(profile.logoStoragePath, { bytes: logo });
  const before = [...f.records.keys()];
  const result = await f.handlers.getAdmissionFormBranding(f.req({ code }));
  assert.equal(result.schoolName, 'Synthetic School');
  assert.equal(result.address, 'School Road');
  assert.equal(result.privacyNotice, 'School admissions privacy notice.');
  assert.equal(result.logoDataUrl, 'data:image/png;base64,' + logo.toString('base64'));
  assert(!JSON.stringify(result).includes(profile.logoStoragePath));
  assert(!JSON.stringify(result).includes(profile.privateNote));
  assert.deepEqual([...f.records.keys()], before);
  const webp = Buffer.from('RIFF\x04\x00\x00\x00WEBP', 'binary');
  f.uploads.set(profile.logoStoragePath, { bytes: webp });
  assert.equal((await f.handlers.getAdmissionFormBranding(f.req({ code }))).logoDataUrl,
    'data:image/webp;base64,' + webp.toString('base64'));
  profile.logoStoragePath = 'schools/other/logos/school-logo';
  assert.equal((await f.handlers.getAdmissionFormBranding(f.req({ code }))).logoAvailable, false);
});

test('one online submission creates one private application and stable reference', async () => {
  const f = fixture(), request = f.submission();
  const first = await f.handlers.submitPublicAdmission(request);
  assert.equal(first.submitted, true);
  assert.match(first.reference, /^SH-[A-F0-9]{24}$/);
  assert.deepEqual(await f.handlers.submitPublicAdmission(request), first);
  const apps = [...f.records].filter(([key]) => /^schools\/s\/admissionApplications\/[^/]+$/.test(key));
  assert.equal(apps.length, 1);
  assert.equal(apps[0][1].status, 'submitted');
  assert.equal(apps[0][1].source, 'online');
  assert.equal([...f.records.keys()].filter(key => key.includes('/students/')).length, 0);
  assert.equal([...f.records.keys()].filter(key => key.startsWith('schools/other/')).length, 0);
  assert.equal([...f.records.keys()].filter(key => key.startsWith('schools/s/admissionAudit/')).length, 1);
  f.records.get('schools/s/admissionConfig/main').publicEnabled = false;
  assert.deepEqual(await f.handlers.submitPublicAdmission(request), first);
  await assert.rejects(f.handlers.submitPublicAdmission(f.submission('another-request-123456')),
    error => error.code === 'failed-precondition');
});

test('invalid class, altered retry and cross-school code cannot create applications', async () => {
  const f = fixture();
  await assert.rejects(f.handlers.submitPublicAdmission(f.req({ ...f.submission().data, optionCode: 'b'.repeat(64) })),
    error => error.code === 'failed-precondition');
  const valid = f.submission();
  await f.handlers.submitPublicAdmission(valid);
  await assert.rejects(f.handlers.submitPublicAdmission(f.req({ ...valid.data,
    application: { ...valid.data.application, child: { ...valid.data.application.child, name: 'Changed' } } })),
  error => error.code === 'already-exists');
  f.records.set('admissionPublicCodes/' + 'B'.repeat(32), { schoolId: 'other' });
  await assert.rejects(f.handlers.submitPublicAdmission(f.req({ ...valid.data, code: 'B'.repeat(32) })),
    error => error.code === 'failed-precondition');
});

test('document bytes are validated and uploaded only to a private school path', async () => {
  const f = fixture(), bytes = Buffer.from('%PDF-1.4\nSynthetic PDF');
  const request = f.submission();
  request.data.documents = [{ role: 'birth_certificate', contentType: 'application/pdf', data: bytes.toString('base64') }];
  await f.handlers.submitPublicAdmission(request);
  assert.equal(f.uploads.size, 1);
  const [path, uploaded] = [...f.uploads][0];
  assert.match(path, /^schools\/s\/admission-documents\/[^/]+\/birth_certificate-0-[a-f0-9]{12}\.pdf$/);
  assert.equal(uploaded.options.metadata.cacheControl, 'private, no-store');
  assert(!JSON.stringify([...f.records.values()]).includes('firebasestorage.googleapis.com'));
  const invalid = f.submission('invalid-document-123456');
  invalid.data.documents = [{ role: 'birth_certificate', contentType: 'application/pdf', data: Buffer.from('not a pdf').toString('base64') }];
  await assert.rejects(f.handlers.submitPublicAdmission(invalid), error => error.code === 'invalid-argument');
});

test('suspended school and outdated privacy version block new intake', async () => {
  const f = fixture();
  f.records.set('schoolAdministration/s', { accessStatus: 'suspended' });
  assert.equal((await f.handlers.resolveAdmissionPortal(f.req({ code }))).available, false);
  await assert.rejects(f.handlers.submitPublicAdmission(f.submission()), error => error.code === 'failed-precondition');
  f.records.delete('schoolAdministration/s');
  const request = f.submission(); request.data.application.declaration.privacyVersion = 'old';
  await assert.rejects(f.handlers.submitPublicAdmission(request), error => error.code === 'failed-precondition');
  assert.equal([...f.records.keys()].filter(key => key.includes('/admissionApplications/')).length, 0);
});

test('a failed upload remains pending and an identical retry completes it once', async () => {
  const f = fixture(), request = f.submission();
  request.data.documents = [{ role: 'birth_certificate', contentType: 'application/pdf',
    data: Buffer.from('%PDF-1.4\nSynthetic PDF').toString('base64') }];
  f.failNextUpload();
  await assert.rejects(f.handlers.submitPublicAdmission(request), /temporary upload failure/);
  const pending = [...f.records].filter(([key]) => /^schools\/s\/admissionApplications\/[^/]+$/.test(key));
  assert.equal(pending.length, 1);
  assert.equal(pending[0][1].status, 'submission_pending');
  const result = await f.handlers.submitPublicAdmission(request);
  assert.equal(result.submitted, true);
  assert.equal(f.records.get(pending[0][0]).status, 'submitted');
  assert.equal(f.uploads.size, 1);
});

test('an expired pending application cannot be revived by retry', async () => {
  const f = fixture(), request = f.submission();
  request.data.documents = [{ role: 'birth_certificate', contentType: 'application/pdf',
    data: Buffer.from('%PDF-1.4\nSynthetic PDF').toString('base64') }];
  f.failNextUpload();
  await assert.rejects(f.handlers.submitPublicAdmission(request), /temporary upload failure/);
  const [path, pending] = [...f.records].find(([key]) => /^schools\/s\/admissionApplications\/[^/]+$/.test(key));
  f.records.set(path, { ...pending, purgeState: 'deleting' });
  await assert.rejects(f.handlers.submitPublicAdmission(request), error => error.code === 'failed-precondition');
});

test('rate limits reject excess submissions without additional applications', async () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) await f.handlers.submitPublicAdmission(f.submission('rate-request-' + i + '-123456'));
  await assert.rejects(f.handlers.submitPublicAdmission(f.submission('rate-request-4-123456')),
    error => error.code === 'resource-exhausted');
  assert.equal([...f.records.keys()].filter(key => /^schools\/s\/admissionApplications\/[^/]+$/.test(key)).length, 3);
});
