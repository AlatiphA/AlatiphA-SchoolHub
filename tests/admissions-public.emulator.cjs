'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const admin = require('../functions/node_modules/firebase-admin');
const { HttpsError } = createRequire(path.resolve('functions/index.js'))('firebase-functions/v2/https');
const { register } = require('../functions/admissions-public');
const { classConfigId } = require('../functions/admissions-foundation');

test('native transactions keep public intake school-scoped and idempotent', async () => {
  assert(process.env.FIRESTORE_EMULATOR_HOST, 'Run with the Firestore emulator');
  const projectId = 'demo-schoolhub-audit';
  const app = admin.initializeApp({ projectId, storageBucket: projectId + '.firebasestorage.app' });
  const db = app.firestore();
  const h = register({ onCall: (_options, fn) => fn, HttpsError, db, admin });
  const code = 'C'.repeat(32), otherCode = 'D'.repeat(32), year = '2026/2027';
  const optionCode = classConfigId(year, 'c1');
  const day = new Date();
  const opensOn = new Date(day.getTime() - 86400000).toISOString().slice(0, 10);
  const closesOn = new Date(day.getTime() + 86400000).toISOString().slice(0, 10);
  const request = { data: { code, optionCode, requestId: 'native-admission-123456',
    documents: [{ role: 'birth_certificate', contentType: 'application/pdf',
      data: Buffer.from('%PDF-1.4\nSynthetic PDF').toString('base64') }],
    application: { academicYear: year, child: { name: 'Synthetic Applicant', gender: 'F', dob: '2016-05-10' },
      guardian: { name: 'Synthetic Guardian', relationship: 'mother', phone: '0241234567', address: 'Synthetic street' },
      declaration: { accepted: true, privacyVersion: 'v1' } } }, rawRequest: { ip: '203.0.113.9' } };
  try {
    await db.doc('admissionPublicCodes/' + code).set({ schoolId: 'admissions-test' });
    await db.doc('admissionPublicCodes/' + otherCode).set({ schoolId: 'another-test' });
    await db.doc('schools/admissions-test').set({ profile: { schoolName: 'Synthetic School',
      address: 'Synthetic Road', phone: '0241234567', email: 'office@example.test',
      logoStoragePath: 'schools/admissions-test/logos/school-logo', privateNote: 'Do not expose' } });
    await admin.storage().bucket().file('schools/admissions-test/logos/school-logo')
      .save(fs.readFileSync('icon-192.png'), { metadata: { contentType: 'image/png' } });
    await db.doc('schools/another-test').set({ profile: { schoolName: 'Other School' } });
    await db.doc('schools/admissions-test/admissionConfig/main').set({ publicCode: code,
      publicEnabled: true, academicYear: year, opensOn, closesOn, privacyVersion: 'v1', privacyNotice: 'Synthetic notice' });
    await db.doc('schools/admissions-test/classes/c1').set({ name: 'Basic One' });
    await db.doc('schools/admissions-test/admissionClasses/' + optionCode).set({ academicYear: year, classId: 'c1', accepting: true, capacity: 3 });
    assert.equal((await h.resolveAdmissionPortal({ data: { code } })).classes[0].name, 'Basic One');
    const branding = await h.getAdmissionFormBranding({ data: { code } });
    assert.equal(branding.address, 'Synthetic Road');
    assert(branding.logoDataUrl.startsWith('data:image/png;base64,'));
    assert(!JSON.stringify(branding).includes('privateNote'));
    assert(!JSON.stringify(branding).includes('logoStoragePath'));
    assert.equal((await h.resolveAdmissionPortal({ data: { code: otherCode } })).available, false);
    assert.equal((await h.getAdmissionFormBranding({ data: { code: otherCode } })).available, false);
    const first = await h.submitPublicAdmission(request);
    assert.match(first.reference, /^SH-[A-F0-9]{24}$/);
    assert.deepEqual(await h.submitPublicAdmission(request), first);
    await db.doc('schools/admissions-test/students/p1').set({ classId: 'c1', isActive: true });
    await db.doc('schools/admissions-test/students/p2').set({ classId: 'c1', isActive: true });
    await db.doc('schools/admissions-test/admissionApplications/accepted').set({
      academicYear: year, classId: 'c1', status: 'accepted' });
    assert.equal((await h.resolveAdmissionPortal({ data: { code } })).available, false);
    await assert.rejects(h.submitPublicAdmission({ ...request, data: { ...request.data,
      requestId: 'native-admission-full-123456' } }), error => error.code === 'resource-exhausted');
    await db.doc('schools/admissions-test/admissionApplications/accepted').delete();
    await db.doc('schools/admissions-test/students/p1').delete();
    await db.doc('schools/admissions-test/students/p2').delete();
    await db.doc('schools/admissions-test/admissionConfig/main').update({ publicEnabled: false });
    assert.deepEqual(await h.submitPublicAdmission(request), first);
    await assert.rejects(h.submitPublicAdmission({ ...request, data: { ...request.data,
      requestId: 'native-admission-second-123456' } }), error => error.code === 'failed-precondition');
    const apps = await db.collection('schools/admissions-test/admissionApplications').get();
    assert.equal(apps.size, 1);
    assert.equal(apps.docs[0].data().status, 'submitted');
    assert.equal(apps.docs[0].data().documents.length, 1);
    const storagePath = apps.docs[0].data().documents[0].storagePath;
    assert(storagePath.startsWith('schools/admissions-test/admission-documents/' + apps.docs[0].id + '/'));
    const [fileBytes] = await admin.storage().bucket().file(storagePath).download();
    assert.equal(fileBytes.toString(), '%PDF-1.4\nSynthetic PDF');
    assert.equal((await db.collection('schools/admissions-test/students').get()).size, 0);
    assert.equal((await db.collection('schools/another-test/admissionApplications').get()).size, 0);
  } finally { await app.delete(); }
});
