'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { createRequire } = require('node:module');
const admin = require('../functions/node_modules/firebase-admin');
const { HttpsError } = createRequire(path.resolve('functions/index.js'))('firebase-functions/v2/https');
const { register, oneMonthAfter } = require('../functions/admissions-review');
const { classConfigId } = require('../functions/admissions-foundation');

test('Head Teacher decisions enforce capacity and rejected files expire after notice', async () => {
  assert(process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_STORAGE_EMULATOR_HOST);
  const app = admin.initializeApp({ projectId: 'demo-schoolhub-audit',
    storageBucket: 'demo-schoolhub-audit.firebasestorage.app' }, 'admission-review-test');
  const db = app.firestore(), school = db.doc('schools/review-test'), year = '2026/2027';
  let clock = new Date('2026-12-31T12:00:00Z');
  const scopedAdmin = { firestore: admin.firestore, storage: () => admin.storage(app) };
  const h = register({ onCall: (_options, fn) => fn, onSchedule: (_options, fn) => fn,
    HttpsError, db, admin: scopedAdmin, now: () => clock });
  const req = (uid, data = {}, expectedSchoolId = 'review-test') => ({
    auth: { uid, token: { email_verified: true } }, data: { expectedSchoolId, ...data }
  });
  const application = (id, status = 'submitted') => school.collection('admissionApplications').doc(id)
    .set({ reference: 'SH-' + id, academicYear: year, classId: 'c1', status,
      child: { name: 'Synthetic Child', dob: '2016-05-10' }, guardian: { name: 'Synthetic Guardian', phone: '+233200000000' },
      createdAt: admin.firestore.Timestamp.fromDate(clock), documents: [] });
  try {
    await school.set({ profile: { schoolName: 'Synthetic School' } });
    await db.doc('users/head-review').set({ schoolId: 'review-test', role: 'headteacher', status: 'active' });
    await db.doc('users/teacher-review').set({ schoolId: 'review-test', role: 'teacher', status: 'active' });
    await school.collection('admissionClasses').doc(classConfigId(year, 'c1'))
      .set({ academicYear: year, classId: 'c1', accepting: true, capacity: 4 });
    for (let i = 0; i < 3; i++) await school.collection('students').doc('p' + i).set({ classId: 'c1', isActive: true });
    await application('a'); await application('b');
    await assert.rejects(h.listAdmissionReviews(req('teacher-review')), error => error.code === 'permission-denied');
    await assert.rejects(h.listAdmissionReviews(req('head-review', {}, 'another-school')),
      error => error.code === 'permission-denied');
    assert.equal((await h.listAdmissionReviews(req('head-review'))).applications.length, 2);
    const decisions = await Promise.allSettled(['a', 'b'].map(applicationId => h.decideAdmission(
      req('head-review', { applicationId, decision: 'accepted', expectedRevision: 0 }))));
    assert.equal(decisions.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(decisions.filter(result => result.status === 'rejected').length, 1);
    const acceptedId = (await school.collection('admissionApplications').doc('a').get()).data().status === 'accepted' ? 'a' : 'b';
    const rejectedId = acceptedId === 'a' ? 'b' : 'a';
    assert.equal((await school.collection('admissionApplications').doc(rejectedId).get()).data().status, 'submitted');
    await assert.rejects(h.decideAdmission(req('head-review', { applicationId: rejectedId,
      decision: 'accepted', expectedRevision: 0 })), error => error.code === 'resource-exhausted');
    await h.markAdmissionDecisionSent(req('head-review', {
      applicationId: acceptedId, contactMethod: 'phone', expectedRevision: 1 }));
    assert.equal((await school.collection('admissionApplications').doc(acceptedId).get()).data().deleteAfter, undefined);
    await school.collection('students').doc('p3').set({ classId: 'c1', isActive: true,
      name: 'Synthetic Child', dob: '2016-05-10' });
    await assert.rejects(h.linkAdmissionStudent(req('head-review', { applicationId: acceptedId,
      studentId: 'p0', expectedRevision: 2 })), error => error.code === 'failed-precondition');
    assert.equal((await h.linkAdmissionStudent(req('head-review', { applicationId: acceptedId,
      studentId: 'p3', expectedRevision: 2 }))).linked, true);
    assert.equal((await school.collection('admissionApplications').doc(acceptedId).get()).data().studentId, 'p3');

    await h.decideAdmission(req('head-review', { applicationId: rejectedId,
      decision: 'rejected', expectedRevision: 0 }));
    const bytes = Buffer.from('%PDF-1.4\nSynthetic document'), storagePath =
      `schools/review-test/admission-documents/${rejectedId}/birth-certificate.pdf`;
    await admin.storage(app).bucket().file(storagePath).save(bytes, { metadata: { contentType: 'application/pdf' } });
    await school.collection('admissionApplications').doc(rejectedId).update({ documents: [{
      type: 'birth_certificate', storagePath, contentType: 'application/pdf', size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex') }] });
    await assert.rejects(h.getAdmissionDocument(req('teacher-review', { applicationId: rejectedId, index: 0 })),
      error => error.code === 'permission-denied');
    assert.equal((await h.getAdmissionDocument(req('head-review', { applicationId: rejectedId, index: 0 }))).base64,
      bytes.toString('base64'));
    await school.collection('admissionRequests').doc('request').set({ appId: rejectedId });
    await school.collection('admissionReferences').doc('SH-' + rejectedId).set({ appId: rejectedId });
    await school.collection('admissionRateLimits').doc('expired').set({ expireAt: admin.firestore.Timestamp.fromDate(new Date('2027-01-29T00:00:00Z')) });
    const old = admin.firestore.Timestamp.fromDate(new Date('2026-12-20T12:00:00Z'));
    const recent = admin.firestore.Timestamp.fromDate(new Date('2026-12-31T10:00:00Z'));
    for (const [id, lastAttemptAt] of [['stale-pending', old], ['recent-retry', recent]]) {
      await school.collection('admissionApplications').doc(id).set({ status: 'submission_pending',
        reference: 'SH-' + id, createdAt: old, lastAttemptAt, child: { name: 'Synthetic Child' } });
      await school.collection('admissionRequests').doc(id).set({ appId: id, state: 'pending' });
      await school.collection('admissionReferences').doc('SH-' + id).set({ appId: id });
      await admin.storage(app).bucket().file(`schools/review-test/admission-documents/${id}/partial.pdf`)
        .save(bytes, { metadata: { contentType: 'application/pdf' } });
    }
    await h.purgeExpiredAdmissions();
    assert.equal((await school.collection('admissionApplications').doc('stale-pending').get()).exists, false);
    assert.equal((await school.collection('admissionRequests').doc('stale-pending').get()).exists, false);
    assert.equal((await school.collection('admissionReferences').doc('SH-stale-pending').get()).exists, false);
    assert.equal((await admin.storage(app).bucket().getFiles({
      prefix: 'schools/review-test/admission-documents/stale-pending/' }))[0].length, 0);
    assert.equal((await school.collection('admissionApplications').doc('recent-retry').get()).exists, true);
    await h.markAdmissionDecisionSent(req('head-review', { applicationId: rejectedId,
      contactMethod: 'phone', expectedRevision: 1 }));
    const rejected = (await school.collection('admissionApplications').doc(rejectedId).get()).data();
    assert.equal(rejected.deleteAfter.toDate().toISOString(), '2027-01-31T12:00:00.000Z');
    clock = new Date('2027-01-30T12:00:00Z');
    await h.purgeExpiredAdmissions();
    assert.equal((await school.collection('admissionApplications').doc(rejectedId).get()).exists, true);
    assert.equal((await school.collection('admissionRateLimits').doc('expired').get()).exists, false);
    clock = new Date('2027-02-01T12:00:00Z');
    await h.purgeExpiredAdmissions();
    assert.equal((await school.collection('admissionApplications').doc(rejectedId).get()).exists, false);
    assert.equal((await school.collection('admissionRequests').doc('request').get()).exists, false);
    assert.equal((await school.collection('admissionReferences').doc('SH-' + rejectedId).get()).exists, false);
    assert.equal((await school.collection('admissionApplications').doc(acceptedId).get()).exists, true);
    const [files] = await admin.storage(app).bucket().getFiles({ prefix: storagePath });
    assert.equal(files.length, 0);
  } finally { await app.delete(); }
});

test('one calendar month clamps short months and preserves time', () => {
  assert.equal(oneMonthAfter(new Date('2026-01-31T08:05:00Z')).toISOString(), '2026-02-28T08:05:00.000Z');
  assert.equal(oneMonthAfter(new Date('2026-12-31T12:00:00Z')).toISOString(), '2027-01-31T12:00:00.000Z');
});
