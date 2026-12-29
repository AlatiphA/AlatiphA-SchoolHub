'use strict';

const crypto = require('node:crypto');
const { classConfigId } = require('./admissions-foundation');
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const contactMethods = new Set(['phone', 'email', 'whatsapp', 'in_person', 'other']);

// One calendar month, clamped to the final day of a shorter month (31 January → 28 February).
function oneMonthAfter(date) {
  const day = date.getUTCDate();
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 2, 0)).getUTCDate();
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, Math.min(day, last),
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
}

function register({ onCall, onSchedule, HttpsError, db, maintenanceDb = db, admin, now = () => new Date() }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const call = handler => onCall({ region: 'us-central1', invoker: 'public' }, handler);
  const stamp = () => admin.firestore.FieldValue.serverTimestamp();
  const timestamp = date => admin.firestore.Timestamp.fromDate(date);
  const schoolRef = schoolId => db.collection('schools').doc(schoolId);

  async function headTeacher(request, tx) {
    const uid = request.auth?.uid;
    if (!uid || request.auth.token?.email_verified !== true) fail('unauthenticated', 'Sign in with a verified school account.');
    const user = (await tx.get(db.collection('users').doc(uid))).data();
    if (!user || user.status !== 'active' || user.role !== 'headteacher' || !idPattern.test(user.schoolId || '')
      || request.data?.expectedSchoolId !== user.schoolId || ['suspended', 'disabled'].includes(user.ownerAccess?.status)) {
      fail('permission-denied', 'Active Head Teacher access to this school is required.');
    }
    const [school, administration] = await Promise.all([
      tx.get(schoolRef(user.schoolId)), tx.get(db.collection('schoolAdministration').doc(user.schoolId))
    ]);
    if (!school.exists || ['deleting', 'deleted'].includes(administration.data()?.state)
      || ['suspended', 'disabled'].includes(administration.data()?.accessStatus)) fail('permission-denied', 'This school is unavailable.');
    return { uid, schoolId: user.schoolId };
  }

  const safeApplication = doc => {
    const data = doc.data() || {};
    return { id: doc.id, reference: data.reference || '', academicYear: data.academicYear || '',
      classId: data.classId || '', child: data.child || {}, guardian: data.guardian || {},
      documents: (data.documents || []).map(file => ({ type: file.type, size: file.size, contentType: file.contentType })),
      status: data.status || '', revision: Number(data.revision || 0), createdAt: data.createdAt || null,
      submittedAt: data.submittedAt || null, decisionSentAt: data.decisionSentAt || null,
      deleteAfter: data.deleteAfter || null, contactMethod: data.contactMethod || '', studentId: data.studentId || '' };
  };

  const listAdmissionReviews = call(async request => {
    const { schoolId } = await db.runTransaction(tx => headTeacher(request, tx));
    const cursor = request.data?.cursor;
    if (cursor !== undefined && !idPattern.test(cursor || '')) fail('invalid-argument', 'Invalid applications page.');
    let query = schoolRef(schoolId).collection('admissionApplications').orderBy('createdAt', 'desc');
    if (cursor) {
      const previous = await schoolRef(schoolId).collection('admissionApplications').doc(cursor).get();
      if (!previous.exists) fail('failed-precondition', 'Applications changed. Reload the first page.');
      query = query.startAfter(previous);
    }
    const rows = await query.limit(51).get(), page = rows.docs.slice(0, 50);
    return { applications: page.map(safeApplication), nextCursor: rows.size > 50 ? page.at(-1).id : '' };
  });

  const getAdmissionDocument = call(async request => {
    const applicationId = request.data?.applicationId, index = request.data?.index;
    if (!idPattern.test(applicationId || '') || !Number.isSafeInteger(index) || index < 0 || index > 4)
      fail('invalid-argument', 'Choose an application document.');
    const { schoolId, file } = await db.runTransaction(async tx => {
      const { schoolId } = await headTeacher(request, tx);
      const app = await tx.get(schoolRef(schoolId).collection('admissionApplications').doc(applicationId));
      if (!app.exists || app.data()?.purgeState === 'deleting') fail('not-found', 'Application is unavailable.');
      const file = app.data().documents?.[index];
      if (!file || typeof file.storagePath !== 'string'
        || !file.storagePath.startsWith(`schools/${schoolId}/admission-documents/${applicationId}/`)
        || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 2_000_000) {
        fail('not-found', 'Document is unavailable.');
      }
      return { schoolId, file };
    });
    const [bytes] = await admin.storage().bucket().file(file.storagePath).download();
    if (bytes.length !== file.size || crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      fail('data-loss', 'The stored document did not match its saved checksum.');
    return { contentType: file.contentType, type: file.type, base64: bytes.toString('base64') };
  });

  const decideAdmission = call(async request => {
    const input = request.data || {};
    if (!idPattern.test(input.applicationId || '') || !['accepted', 'rejected'].includes(input.decision)
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      fail('invalid-argument', 'Choose a valid application and decision.');
    }
    return db.runTransaction(async tx => {
      const { uid, schoolId } = await headTeacher(request, tx), school = schoolRef(schoolId);
      const ref = school.collection('admissionApplications').doc(input.applicationId), snap = await tx.get(ref);
      if (!snap.exists) fail('not-found', 'Application not found.');
      const app = snap.data();
      if (Number(app.revision || 0) !== input.expectedRevision) fail('aborted', 'Application changed. Reload before deciding.');
      if (app.status !== 'submitted' || app.purgeState) fail('failed-precondition', 'Only a submitted application can be decided.');
      if (input.decision === 'accepted') {
        const classRef = school.collection('admissionClasses').doc(classConfigId(app.academicYear, app.classId));
        const [classSnap, pupils, accepted] = await Promise.all([
          tx.get(classRef), tx.get(school.collection('students').where('classId', '==', app.classId)),
          tx.get(school.collection('admissionApplications').where('status', '==', 'accepted'))
        ]);
        const config = classSnap.data() || {}, capacity = config.capacity;
        if (!classSnap.exists || config.classId !== app.classId || config.academicYear !== app.academicYear
          || !Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1000) {
          fail('failed-precondition', 'Review this class’s admissions capacity before accepting.');
        }
        const activeIds = new Set(pupils.docs.filter(doc => doc.data()?.isActive !== false).map(doc => doc.id));
        const otherAccepted = accepted.docs.filter(doc => {
          const item = doc.data() || {};
          return item.classId === app.classId && item.academicYear === app.academicYear
            && !activeIds.has(item.studentId || item.enrolledStudentId);
        }).length;
        if (activeIds.size + otherAccepted >= capacity) {
          fail('resource-exhausted', 'This class is at capacity. No place was awarded.');
        }
        // All acceptance decisions update the same class document, so simultaneous
        // decisions conflict and the losing transaction must reread occupancy.
        tx.update(classRef, { seatRevision: Number(config.seatRevision || 0) + 1 });
      }
      const revision = input.expectedRevision + 1;
      tx.update(ref, { status: input.decision, revision, decisionAt: stamp(), decisionBy: uid });
      tx.create(ref.collection('statusHistory').doc(crypto.randomUUID()), {
        from: 'submitted', to: input.decision, actorUid: uid, at: stamp()
      });
      tx.create(school.collection('admissionAudit').doc(crypto.randomUUID()), {
        action: 'application_decided', applicationId: input.applicationId, decision: input.decision,
        actorUid: uid, actorRole: 'headteacher', at: stamp()
      });
      return { status: input.decision, revision };
    });
  });

  const markAdmissionDecisionSent = call(async request => {
    const input = request.data || {};
    if (!idPattern.test(input.applicationId || '') || !contactMethods.has(input.contactMethod)
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      fail('invalid-argument', 'Choose how the family was contacted.');
    }
    return db.runTransaction(async tx => {
      const { uid, schoolId } = await headTeacher(request, tx);
      const ref = schoolRef(schoolId).collection('admissionApplications').doc(input.applicationId);
      const snap = await tx.get(ref), app = snap.data() || {};
      if (!snap.exists) fail('not-found', 'Application not found.');
      if (Number(app.revision || 0) !== input.expectedRevision) fail('aborted', 'Application changed. Reload before saving.');
      if (!['accepted', 'rejected'].includes(app.status) || app.decisionSentAt || app.purgeState) {
        fail('failed-precondition', 'Record and send the decision before marking it sent.');
      }
      const sentAt = now(), revision = input.expectedRevision + 1;
      const update = { decisionSentAt: timestamp(sentAt), contactMethod: input.contactMethod,
        revision, updatedBy: uid };
      if (app.status === 'rejected') update.deleteAfter = timestamp(oneMonthAfter(sentAt));
      tx.update(ref, update);
      tx.create(ref.collection('statusHistory').doc(crypto.randomUUID()), {
        from: app.status, to: app.status, action: 'decision_sent', actorUid: uid, at: stamp()
      });
      return { status: app.status, revision, decisionSentAt: update.decisionSentAt,
        deleteAfter: update.deleteAfter || null };
    });
  });

  const linkAdmissionStudent = call(async request => {
    const input = request.data || {};
    if (!idPattern.test(input.applicationId || '') || !idPattern.test(input.studentId || '')
      || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
      fail('invalid-argument', 'Choose an accepted application and matching pupil.');
    }
    return db.runTransaction(async tx => {
      const { uid, schoolId } = await headTeacher(request, tx), school = schoolRef(schoolId);
      const ref = school.collection('admissionApplications').doc(input.applicationId);
      const [appSnap, pupilSnap, links] = await Promise.all([
        tx.get(ref), tx.get(school.collection('students').doc(input.studentId)),
        tx.get(school.collection('admissionApplications').where('studentId', '==', input.studentId))
      ]);
      const application = appSnap.data() || {}, pupil = pupilSnap.data() || {};
      if (!appSnap.exists || Number(application.revision || 0) !== input.expectedRevision) {
        fail('aborted', 'Application changed. Reload before linking.');
      }
      const sameName = value => String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('en');
      if (application.status !== 'accepted' || application.studentId || application.purgeState
        || !pupilSnap.exists || pupil.isActive === false || pupil.classId !== application.classId
        || sameName(pupil.name) !== sameName(application.child?.name) || pupil.dob !== application.child?.dob
        || links.docs.some(doc => doc.id !== input.applicationId)) {
        fail('failed-precondition', 'Choose the active pupil with the same name, date of birth and class.');
      }
      const classRef = school.collection('admissionClasses').doc(classConfigId(application.academicYear, application.classId));
      const classSnap = await tx.get(classRef);
      if (!classSnap.exists) fail('failed-precondition', 'Admissions class settings are missing.');
      tx.update(classRef, { seatRevision: Number(classSnap.data().seatRevision || 0) + 1 });
      tx.update(ref, { studentId: input.studentId, revision: input.expectedRevision + 1,
        linkedAt: stamp(), linkedBy: uid });
      tx.create(school.collection('admissionAudit').doc(crypto.randomUUID()), {
        action: 'application_linked_to_pupil', applicationId: input.applicationId,
        actorUid: uid, actorRole: 'headteacher', at: stamp()
      });
      return { linked: true, revision: input.expectedRevision + 1 };
    });
  });

  async function purgeApplication(schoolId, doc, cutoff, pending = false) {
    const school = maintenanceDb.collection('schools').doc(schoolId), ref = school.collection('admissionApplications').doc(doc.id);
    const approved = await maintenanceDb.runTransaction(async tx => {
      const snap = await tx.get(ref), app = snap.data() || {};
      if (!snap.exists) return null;
      if (pending) {
        const sevenDaysAgo = cutoff.getTime() - 7 * 24 * 60 * 60 * 1000;
        const quietForDay = cutoff.getTime() - 24 * 60 * 60 * 1000;
        if (app.status !== 'submission_pending' || !app.createdAt?.toDate
          || app.createdAt.toDate().getTime() > sevenDaysAgo
          || (app.lastAttemptAt?.toDate?.() || app.createdAt.toDate()).getTime() > quietForDay) return null;
      } else if (app.status !== 'rejected' || !app.decisionSentAt
        || !app.deleteAfter?.toDate || app.deleteAfter.toDate() > cutoff) return null;
      if (app.purgeState !== 'deleting') tx.update(ref, { purgeState: 'deleting', purgeStartedAt: stamp() });
      return { reference: app.reference };
    });
    if (!approved) return false;
    const prefix = `schools/${schoolId}/admission-documents/${doc.id}/`;
    const [files] = await admin.storage().bucket().getFiles({ prefix, versions: true });
    for (const file of files) await file.delete({ ignoreNotFound: true });
    for (const collection of ['admissionRequests', 'admissionAudit']) {
      const matches = await school.collection(collection).where(collection === 'admissionRequests' ? 'appId' : 'applicationId', '==', doc.id).get();
      for (const item of matches.docs) await item.ref.delete();
    }
    if (approved.reference) await school.collection('admissionReferences').doc(approved.reference).delete();
    await maintenanceDb.recursiveDelete(ref);
    return true;
  }

  const purgeExpiredAdmissions = onSchedule ? onSchedule({ schedule: 'every day 02:00', timeZone: 'Etc/UTC',
    region: 'us-central1', timeoutSeconds: 540, memory: '512MiB' }, async () => {
    const cutoff = now(); let removed = 0, abandoned = 0, expiredCounters = 0;
    const schools = await maintenanceDb.collection('schools').get();
    for (const school of schools.docs) {
      let cursor = null;
      for (let page = 0; page < 20; page++) {
        let query = school.ref.collection('admissionApplications').where('deleteAfter', '<=', timestamp(cutoff))
          .orderBy('deleteAfter').limit(100);
        if (cursor) query = query.startAfter(cursor);
        const due = await query.get();
        for (const doc of due.docs) {
          try { if (await purgeApplication(school.id, doc, cutoff)) removed++; }
          catch (error) { console.error('Admissions retention cleanup failed', { schoolId: school.id, applicationId: doc.id, error }); }
        }
        if (due.size < 100) break;
        cursor = due.docs.at(-1);
      }
      cursor = null;
      for (let page = 0; page < 20; page++) {
        let query = school.ref.collection('admissionApplications').where('status', '==', 'submission_pending').limit(100);
        if (cursor) query = query.startAfter(cursor);
        const pending = await query.get();
        for (const doc of pending.docs) {
          try { if (await purgeApplication(school.id, doc, cutoff, true)) abandoned++; }
          catch (error) { console.error('Abandoned admission cleanup failed', { schoolId: school.id, applicationId: doc.id, error }); }
        }
        if (pending.size < 100) break;
        cursor = pending.docs.at(-1);
      }
      cursor = null;
      for (let page = 0; page < 20; page++) {
        let query = school.ref.collection('admissionRateLimits').where('expireAt', '<=', timestamp(cutoff))
          .orderBy('expireAt').limit(100);
        if (cursor) query = query.startAfter(cursor);
        const due = await query.get();
        for (const doc of due.docs) { await doc.ref.delete(); expiredCounters++; }
        if (due.size < 100) break;
        cursor = due.docs.at(-1);
      }
    }
    console.info('Admissions retention cleanup completed', { removed, abandoned, expiredCounters });
  }) : undefined;

  return { listAdmissionReviews, getAdmissionDocument, decideAdmission, markAdmissionDecisionSent, linkAdmissionStudent,
    ...(purgeExpiredAdmissions ? { purgeExpiredAdmissions } : {}) };
}

module.exports = { register, oneMonthAfter };
