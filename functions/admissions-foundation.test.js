'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { register, classConfigId } = require('./admissions-foundation');

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function fixture() {
  const records = new Map([
    ['users/head', { schoolId: 's', role: 'headteacher', status: 'active' }],
    ['users/teacher', { schoolId: 's', role: 'teacher', status: 'active' }],
    ['users/foreign', { schoolId: 'other', role: 'headteacher', status: 'active' }],
    ['users/disabled', { schoolId: 's', role: 'headteacher', status: 'disabled' }],
    ['schools/s', { ownerUid: 'head', profile: { schoolName: 'School' } }],
    ['schools/other', { ownerUid: 'foreign', profile: { schoolName: 'Other' } }],
    ['schools/s/classes/c1', { id: 'c1', name: 'Basic One' }]
  ]);
  const ref = path => ({ path, collection: name => ref(path + '/' + name), doc: id => ref(path + '/' + id) });
  const snap = path => ({ exists: records.has(path), data: () => records.get(path) });
  const db = {
    collection: ref,
    runTransaction: async fn => {
      const writes = [];
      const tx = {
        get: async item => snap(item.path),
        set: (item, data) => writes.push(['set', item.path, data]),
        create: (item, data) => writes.push(['create', item.path, data])
      };
      const result = await fn(tx);
      for (const [kind, path] of writes) if (kind === 'create' && records.has(path)) throw Error('already exists');
      for (const [, path, data] of writes) records.set(path, data);
      return result;
    }
  };
  const handlers = register({ onCall: (_options, fn) => fn, HttpsError, db,
    admin: { firestore: { FieldValue: { serverTimestamp: () => 'server-time' } } } });
  const req = (uid, data = {}, verified = true) => ({ auth: uid ? { uid, token: { email_verified: verified } } : null,
    data: { expectedSchoolId: 's', ...data } });
  const settings = (revision = 0) => req('head', { expectedRevision: revision,
    academicYear: '2026/2027', opensOn: '2026-08-01', closesOn: '2026-10-31', publicInstructions: 'Apply at the school office.' });
  return { records, handlers, req, settings };
}

test('foundation starts absent and creates one private, disabled school configuration and opaque lookup', async () => {
  const f = fixture();
  assert.deepEqual(await f.handlers.getAdmissionFoundation(f.req('head')), { configured: false, publicEnabled: false });
  assert.equal([...f.records.keys()].filter(key => key.includes('admission')).length, 0);
  const saved = await f.handlers.saveAdmissionFoundation(f.settings());
  assert.match(saved.publicCode, /^[A-F0-9]{32}$/);
  assert.equal(saved.publicEnabled, false);
  assert.equal(saved.revision, 1);
  assert.equal(f.records.get('admissionPublicCodes/' + saved.publicCode).schoolId, 's');
  assert.equal((await f.handlers.getAdmissionFoundation(f.req('head'))).publicCode, saved.publicCode);
  const next = await f.handlers.saveAdmissionFoundation(f.settings(1));
  assert.equal(next.publicCode, saved.publicCode);
  assert.equal(next.revision, 2);
  assert.equal([...f.records.keys()].filter(key => key.startsWith('admissionPublicCodes/')).length, 1);
  assert.equal([...f.records.keys()].filter(key => key.startsWith('schools/s/admissionAudit/')).length, 2);
});

test('only verified active Head Teacher of the named school may read or save settings', async () => {
  const f = fixture();
  for (const request of [f.req(null), f.req('head', {}, false), f.req('teacher'), f.req('disabled'),
    f.req('foreign'), f.req('head', { expectedSchoolId: 'other' })]) {
    await assert.rejects(f.handlers.getAdmissionFoundation(request), e => ['unauthenticated', 'permission-denied'].includes(e.code));
    await assert.rejects(f.handlers.saveAdmissionFoundation({ ...request, data: { ...f.settings().data, ...request.data } }));
  }
  f.records.set('schoolAdministration/s', { accessStatus: 'suspended' });
  await assert.rejects(f.handlers.getAdmissionFoundation(f.req('head')), e => e.code === 'permission-denied');
  assert.equal([...f.records.keys()].filter(key => key.includes('admission')).length, 0);
});

test('portal activation and stale or malformed settings are rejected without writes', async () => {
  const f = fixture();
  for (const change of [{ publicEnabled: true }, { academicYear: '2026/2029' },
    { opensOn: '2026-02-30' }, { closesOn: '2026-07-31' }, { publicInstructions: 3 }]) {
    await assert.rejects(f.handlers.saveAdmissionFoundation({ ...f.settings(), data: { ...f.settings().data, ...change } }),
      e => e.code === 'invalid-argument');
  }
  assert.equal([...f.records.keys()].filter(key => key.includes('admission')).length, 0);
  await f.handlers.saveAdmissionFoundation(f.settings());
  await assert.rejects(f.handlers.saveAdmissionFoundation(f.settings()), e => e.code === 'aborted');
  assert.equal([...f.records.keys()].filter(key => key.startsWith('schools/s/admissionAudit/')).length, 1);
});

test('changing the admissions notice requires a new version for recorded declarations', async () => {
  const f = fixture();
  await f.handlers.saveAdmissionFoundation(f.settings());
  const prior = f.records.get('schools/s/admissionConfig/main');
  const changed = f.settings(1);
  changed.data.privacyNotice = 'A different notice for families.';
  await assert.rejects(f.handlers.saveAdmissionFoundation(changed), error => error.code === 'failed-precondition');
  assert.equal(f.records.get('schools/s/admissionConfig/main').revision, prior.revision);
  changed.data.privacyVersion = 'Admissions 2026 revision 2';
  assert.equal((await f.handlers.saveAdmissionFoundation(changed)).revision, 2);
});

test('class configuration uses an existing school class, explicit capacity and optimistic revision', async () => {
  const f = fixture(), input = { classId: 'c1', expectedRevision: 0, capacity: 40, warningAt: 35, accepting: true };
  await assert.rejects(f.handlers.saveAdmissionClassConfig(f.req('head', input)), e => e.code === 'failed-precondition');
  await f.handlers.saveAdmissionFoundation(f.settings());
  assert.deepEqual(await f.handlers.getAdmissionClassConfig(f.req('head', { classId: 'c1' })),
    { configured: false, academicYear: '2026/2027', classId: 'c1', accepting: false });
  const saved = await f.handlers.saveAdmissionClassConfig(f.req('head', input));
  assert.equal(saved.capacity, 40);
  assert.equal(saved.revision, 1);
  assert.equal(f.records.get('schools/s/admissionClasses/' + classConfigId('2026/2027', 'c1')).classId, 'c1');
  await assert.rejects(f.handlers.saveAdmissionClassConfig(f.req('head', input)), e => e.code === 'aborted');
  for (const change of [{ classId: 'foreign' }, { warningAt: 41 }, { capacity: -1 }, { accepting: 'yes' }]) {
    await assert.rejects(f.handlers.saveAdmissionClassConfig(f.req('head', { ...input, ...change })));
  }
  await assert.rejects(f.handlers.saveAdmissionClassConfig(f.req('teacher', input)), e => e.code === 'permission-denied');
  assert.equal((await f.handlers.getAdmissionClassConfig(f.req('head', { classId: 'c1' }))).revision, 1);
});

test('portal opens only with a school notice, period and accepting class; closing preserves records', async () => {
  const f = fixture();
  await f.handlers.saveAdmissionFoundation(f.settings());
  await f.handlers.saveAdmissionClassConfig(f.req('head',
    { classId: 'c1', expectedRevision: 0, capacity: 40, warningAt: 35, accepting: true }));
  const enable = revision => f.handlers.setAdmissionPortalState(f.req('head',
    { expectedRevision: revision, enabled: true, acceptingClassId: 'c1' }));
  await assert.rejects(enable(1), e => e.code === 'failed-precondition');
  const notice = 'The school collects child and guardian details for admissions review. Only authorised staff review applications and supporting documents.';
  await f.handlers.saveAdmissionFoundation({ ...f.settings(1), data: {
    ...f.settings(1).data, privacyNotice: notice, privacyVersion: 'Admissions 2026'
  } });
  const opened = await enable(2);
  assert.equal(opened.publicEnabled, true);
  await assert.rejects(enable(2), e => e.code === 'aborted');
  const closed = await f.handlers.setAdmissionPortalState(f.req('head',
    { expectedRevision: 3, enabled: false }));
  assert.equal(closed.publicEnabled, false);
  assert.equal(f.records.get('schools/s/admissionClasses/' + classConfigId('2026/2027', 'c1')).accepting, true);
  await assert.rejects(f.handlers.setAdmissionPortalState(f.req('teacher',
    { expectedRevision: 4, enabled: true, acceptingClassId: 'c1' })), e => e.code === 'permission-denied');
});
