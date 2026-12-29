'use strict';

const crypto = require('node:crypto');

const yearPattern = /^(\d{4})\/(\d{4})$/;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const allowedSettings = new Set(['expectedSchoolId', 'expectedRevision', 'academicYear', 'opensOn', 'closesOn', 'publicInstructions', 'privacyNotice', 'privacyVersion']);
const allowedClass = new Set(['expectedSchoolId', 'expectedRevision', 'classId', 'capacity', 'warningAt', 'accepting']);
const classConfigId = (year, classId) => crypto.createHash('sha256').update(JSON.stringify([year, classId])).digest('hex');

function register({ onCall, HttpsError, db, admin }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const call = handler => onCall({ region: 'us-central1', invoker: 'public' }, handler);
  const stamp = () => admin.firestore.FieldValue.serverTimestamp();
  const schoolRef = schoolId => db.collection('schools').doc(schoolId);
  const configRef = schoolId => schoolRef(schoolId).collection('admissionConfig').doc('main');

  async function headTeacher(request, tx) {
    const uid = request.auth?.uid;
    if (!uid || request.auth.token?.email_verified !== true) fail('unauthenticated', 'Sign in with a verified school account.');
    const user = (await tx.get(db.collection('users').doc(uid))).data();
    if (!user || user.status !== 'active' || user.role !== 'headteacher' || !idPattern.test(user.schoolId || '')
      || request.data?.expectedSchoolId !== user.schoolId
      || ['suspended', 'disabled'].includes(user.ownerAccess?.status)) {
      fail('permission-denied', 'Active Head Teacher access to this school is required.');
    }
    const [school, administration] = await Promise.all([
      tx.get(schoolRef(user.schoolId)), tx.get(db.collection('schoolAdministration').doc(user.schoolId))
    ]);
    if (!school.exists || ['deleting', 'deleted'].includes(administration.data()?.state)
      || ['suspended', 'disabled'].includes(administration.data()?.accessStatus)) {
      fail('permission-denied', 'This school is unavailable.');
    }
    return { uid, schoolId: user.schoolId };
  }

  function date(value, label) {
    if (value === '') return '';
    const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? new Date(value + 'T00:00:00Z') : null;
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
      fail('invalid-argument', `Enter a valid ${label}.`);
    }
    return value;
  }

  const getAdmissionFoundation = call(async request => db.runTransaction(async tx => {
    const { schoolId } = await headTeacher(request, tx);
    const snap = await tx.get(configRef(schoolId));
    return snap.exists ? { configured: true, ...snap.data() } : { configured: false, publicEnabled: false };
  }));

  const saveAdmissionFoundation = call(async request => {
    const input = request.data || {};
    if (Object.keys(input).some(key => !allowedSettings.has(key))
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      fail('invalid-argument', 'Invalid admissions settings request.');
    }
    const match = typeof input.academicYear === 'string' && input.academicYear.match(yearPattern);
    if (!match || Number(match[2]) !== Number(match[1]) + 1) fail('invalid-argument', 'Enter an academic year as consecutive YYYY/YYYY years.');
    const opensOn = date(input.opensOn, 'opening date'), closesOn = date(input.closesOn, 'closing date');
    if ((opensOn && !closesOn) || (!opensOn && closesOn) || (opensOn && opensOn > closesOn)) {
      fail('invalid-argument', 'Choose a valid opening and closing period.');
    }
    const publicInstructions = input.publicInstructions;
    if (typeof publicInstructions !== 'string' || publicInstructions.trim().length > 1200) {
      fail('invalid-argument', 'Admissions instructions must be text of at most 1,200 characters.');
    }
    const privacyNotice = input.privacyNotice === undefined ? '' : input.privacyNotice;
    const privacyVersion = input.privacyVersion === undefined ? '' : input.privacyVersion;
    if (typeof privacyNotice !== 'string' || privacyNotice.length > 4000
      || typeof privacyVersion !== 'string' || privacyVersion.length > 80) {
      fail('invalid-argument', 'Enter a valid school admissions privacy notice and version.');
    }
    return db.runTransaction(async tx => {
      const { uid, schoolId } = await headTeacher(request, tx);
      const ref = configRef(schoolId), prior = await tx.get(ref), previous = prior.data() || {};
      if (Number(previous.revision || 0) !== input.expectedRevision) {
        fail('aborted', 'Admissions settings changed on another device. Reload before saving.');
      }
      if (prior.exists && String(previous.privacyNotice || '').trim() !== privacyNotice.trim()
        && String(previous.privacyVersion || '').trim() === privacyVersion.trim()) {
        fail('failed-precondition', 'Change the admissions privacy notice version when changing its text.');
      }
      const code = previous.publicCode || crypto.randomBytes(16).toString('hex').toUpperCase();
      const revision = input.expectedRevision + 1;
      const next = { schemaVersion: 1, publicCode: code, publicEnabled: false,
        academicYear: input.academicYear, opensOn, closesOn, publicInstructions: publicInstructions.trim(),
        privacyNotice: privacyNotice.trim(), privacyVersion: privacyVersion.trim(),
        revision, createdAt: previous.createdAt || stamp(), updatedAt: stamp(), updatedBy: uid };
      if (!prior.exists) tx.create(db.collection('admissionPublicCodes').doc(code), { schoolId, createdAt: stamp() });
      tx.set(ref, next);
      tx.create(schoolRef(schoolId).collection('admissionAudit').doc(crypto.randomUUID()), {
        action: prior.exists ? 'settings_updated' : 'foundation_created', actorUid: uid,
        actorRole: 'headteacher', revision, changedKeys: ['academicYear', 'opensOn', 'closesOn', 'publicInstructions', 'privacyNotice', 'privacyVersion'],
        at: stamp()
      });
      return { configured: true, ...next };
    });
  });

  const getAdmissionClassConfig = call(async request => db.runTransaction(async tx => {
    const { schoolId } = await headTeacher(request, tx);
    const classId = request.data?.classId;
    if (!idPattern.test(classId || '')) fail('invalid-argument', 'Choose a valid class.');
    const config = await tx.get(configRef(schoolId));
    if (!config.exists) fail('failed-precondition', 'Save admissions settings first.');
    if (!(await tx.get(schoolRef(schoolId).collection('classes').doc(classId))).exists) {
      fail('not-found', 'This school class no longer exists.');
    }
    const year = config.data().academicYear;
    const snap = await tx.get(schoolRef(schoolId).collection('admissionClasses').doc(classConfigId(year, classId)));
    return snap.exists ? { configured: true, ...snap.data() } : { configured: false, academicYear: year, classId, accepting: false };
  }));

  const saveAdmissionClassConfig = call(async request => {
    const input = request.data || {};
    if (Object.keys(input).some(key => !allowedClass.has(key)) || !idPattern.test(input.classId || '')
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0
      || !Number.isSafeInteger(input.capacity) || input.capacity < 1 || input.capacity > 1000
      || !Number.isSafeInteger(input.warningAt) || input.warningAt < 1 || input.warningAt > input.capacity
      || typeof input.accepting !== 'boolean') fail('invalid-argument', 'Invalid class admissions capacity or warning threshold.');
    return db.runTransaction(async tx => {
      const { uid, schoolId } = await headTeacher(request, tx);
      const school = schoolRef(schoolId), foundation = await tx.get(configRef(schoolId));
      if (!foundation.exists) fail('failed-precondition', 'Save admissions settings first.');
      const year = foundation.data().academicYear;
      const classSnap = await tx.get(school.collection('classes').doc(input.classId));
      if (!classSnap.exists) fail('not-found', 'This school class no longer exists.');
      const ref = school.collection('admissionClasses').doc(classConfigId(year, input.classId));
      const prior = await tx.get(ref), previous = prior.data() || {};
      if (Number(previous.revision || 0) !== input.expectedRevision) {
        fail('aborted', 'Class admissions settings changed on another device. Reload before saving.');
      }
      const revision = input.expectedRevision + 1;
      const next = { schemaVersion: 1, academicYear: year, classId: input.classId,
        accepting: input.accepting, capacity: input.capacity, warningAt: input.warningAt,
        revision, seatRevision: Number(previous.seatRevision || 0),
        createdAt: previous.createdAt || stamp(), updatedAt: stamp(), updatedBy: uid };
      tx.set(ref, next);
      tx.create(school.collection('admissionAudit').doc(crypto.randomUUID()), {
        action: 'class_config_updated', actorUid: uid, actorRole: 'headteacher',
        classId: input.classId, academicYear: year, revision,
        changedKeys: ['accepting', 'capacity', 'warningAt'], at: stamp()
      });
      return { configured: true, ...next };
    });
  });

  const setAdmissionPortalState = call(async request => {
    const input = request.data || {};
    if (Object.keys(input).some(key => !['expectedSchoolId', 'expectedRevision', 'enabled', 'acceptingClassId'].includes(key))
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1
      || typeof input.enabled !== 'boolean') fail('invalid-argument', 'Invalid portal setting.');
    return db.runTransaction(async tx => {
      const { uid, schoolId } = await headTeacher(request, tx);
      const school = schoolRef(schoolId), ref = configRef(schoolId), snap = await tx.get(ref);
      if (!snap.exists) fail('failed-precondition', 'Save admissions settings first.');
      const current = snap.data();
      if (current.revision !== input.expectedRevision) fail('aborted', 'Admissions settings changed. Reload before saving.');
      if (input.enabled) {
        if (!current.opensOn || !current.closesOn || String(current.privacyNotice || '').trim().length < 80
          || !String(current.privacyVersion || '').trim()
          || !idPattern.test(input.acceptingClassId || '')) {
          fail('failed-precondition', 'Set the admission period, school privacy notice and an accepting class before opening the portal.');
        }
        const [classSnap, classConfig] = await Promise.all([
          tx.get(school.collection('classes').doc(input.acceptingClassId)),
          tx.get(school.collection('admissionClasses').doc(classConfigId(current.academicYear, input.acceptingClassId)))
        ]);
        if (!classSnap.exists || !classConfig.exists || classConfig.data().accepting !== true) {
          fail('failed-precondition', 'Choose a configured class accepting applications.');
        }
      }
      const next = { ...current, publicEnabled: input.enabled, revision: current.revision + 1,
        updatedAt: stamp(), updatedBy: uid };
      tx.set(ref, next);
      tx.create(school.collection('admissionAudit').doc(crypto.randomUUID()), {
        action: input.enabled ? 'portal_enabled' : 'portal_disabled', actorUid: uid,
        actorRole: 'headteacher', revision: next.revision, at: stamp()
      });
      return { configured: true, ...next };
    });
  });

  return { getAdmissionFoundation, saveAdmissionFoundation, getAdmissionClassConfig, saveAdmissionClassConfig, setAdmissionPortalState };
}

module.exports = { register, classConfigId };
