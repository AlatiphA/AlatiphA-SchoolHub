'use strict';

const crypto = require('node:crypto');

function register({ onCall, HttpsError, db, admin }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const call = fn => onCall({ region: 'us-central1', invoker: 'public', timeoutSeconds: 90 }, fn);
  const normalizeEmail = value => String(value || '').trim().toLowerCase();
  const schoolIdValid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const recordIdValid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const reportIdFor = (studentId, term, year) => hash(`${studentId}\u0000${term}\u0000${year}`);
  const schoolRef = id => db.collection('schools').doc(id);
  const emailFor = req => normalizeEmail(req.auth?.token?.email);
  const requireSignedIn = req => {
    if (!req.auth) fail('unauthenticated', 'Sign in to continue.');
    if (req.auth.token?.email_verified !== true || !emailFor(req)) {
      fail('failed-precondition', 'Verify your email address before using the Parent Portal.');
    }
  };

  async function headTeacher(req) {
    requireSignedIn(req);
    const user = (await db.collection('users').doc(req.auth.uid).get()).data();
    if (!user || user.role !== 'headteacher' || user.status !== 'active' || !user.schoolId) {
      fail('permission-denied', 'Only the active Head Teacher can manage Parent Portal access.');
    }
    if (req.data?.expectedSchoolId !== user.schoolId) {
      fail('failed-precondition', 'Your school changed. Reopen the Parent Portal and try again.');
    }
    return user;
  }

  async function parentMembership(req) {
    requireSignedIn(req);
    const user = (await db.collection('users').doc(req.auth.uid).get()).data();
    if (!user || user.role !== 'parent' || user.status !== 'active' || !user.schoolId) {
      fail('permission-denied', 'This account does not have active Parent Portal access.');
    }
    if (normalizeEmail(user.email) !== emailFor(req)) {
      fail('permission-denied', 'Sign in with the verified email linked to this Parent Portal.');
    }
    return user;
  }

  const publishParentReportCard = call(async req => {
    requireSignedIn(req);
    const user = (await db.collection('users').doc(req.auth.uid).get()).data();
    if (!user || user.status !== 'active' || !user.schoolId || !['headteacher', 'teacher'].includes(user.role)
      || req.data?.expectedSchoolId !== user.schoolId) fail('permission-denied', 'School report access is required.');
    const studentId = req.data?.studentId;
    if (!recordIdValid(studentId)) fail('invalid-argument', 'Choose a learner.');
    const school = schoolRef(user.schoolId);
    const [schoolSnap, studentSnap] = await Promise.all([school.get(), school.collection('students').doc(studentId).get()]);
    if (!schoolSnap.exists || !studentSnap.exists || studentSnap.data()?.isActive === false) fail('not-found', 'The active learner was not found.');
    const classId = studentSnap.data()?.classId;
    if (!recordIdValid(classId)) fail('failed-precondition', 'The learner needs a class.');
    if (user.role === 'teacher' && (!(user.assignedClassIds || []).includes(classId) || !(user.formClassIds || []).includes(classId))) {
      fail('permission-denied', 'Only the Head Teacher or assigned class/form teacher can publish this report.');
    }
    const profile = schoolSnap.data()?.profile || {};
    const term = String(profile.currentTerm || '');
    const year = String(profile.currentYear || '');
    if (!term || !year || req.data?.term !== term || req.data?.year !== year) {
      fail('failed-precondition', 'The school term changed. Generate the report again before publishing.');
    }
    const encoded = req.data?.pdfBase64;
    if (typeof encoded !== 'string' || encoded.length > 7_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      fail('invalid-argument', 'The report PDF is missing or too large.');
    }
    const pdf = Buffer.from(encoded, 'base64');
    if (!pdf.length || pdf.length > 5_000_000 || pdf.subarray(0, 5).toString() !== '%PDF-') {
      fail('invalid-argument', 'Only a valid report PDF up to 5 MB can be published.');
    }
    const reportId = reportIdFor(studentId, term, year);
    const storagePath = `schools/${user.schoolId}/published-reports/${studentId}/${reportId}.pdf`;
    await admin.storage().bucket().file(storagePath).save(pdf, {
      resumable: false,
      metadata: { contentType: 'application/pdf', cacheControl: 'private, no-store' }
    });
    await school.collection('publishedReports').doc(reportId).set({
      studentId, classId, term, year, storagePath, publishedBy: req.auth.uid,
      publishedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    return { published: true, reportId, studentName: String(studentSnap.data()?.name || 'Learner').slice(0, 200) };
  });

  const getParentReportCard = call(async req => {
    const parent = await parentMembership(req);
    const reportId = req.data?.reportId;
    if (typeof reportId !== 'string' || !/^[a-f0-9]{64}$/.test(reportId)) fail('invalid-argument', 'Choose a published report.');
    const school = schoolRef(parent.schoolId);
    const [linkSnap, reportSnap] = await Promise.all([
      school.collection('parentPortalAccess').doc(req.auth.uid).get(),
      school.collection('publishedReports').doc(reportId).get()
    ]);
    const report = reportSnap.data() || {};
    if (!reportSnap.exists || !recordIdValid(report.studentId) || !Array.isArray(linkSnap.data()?.studentIds)
      || !linkSnap.data().studentIds.includes(report.studentId)) {
      fail('permission-denied', 'This report is not available to your parent account.');
    }
    const expectedPath = `schools/${parent.schoolId}/published-reports/${report.studentId}/${reportId}.pdf`;
    if (report.storagePath !== expectedPath) fail('data-loss', 'The report location is invalid. Contact the school.');
    const [pdf] = await admin.storage().bucket().file(expectedPath).download();
    if (pdf.length > 5_000_000) fail('resource-exhausted', 'This report is too large to download here. Contact the school.');
    return { pdfBase64: pdf.toString('base64'), filename: `SchoolHub_${report.term}_${report.year}_report.pdf` };
  });

  const getSchoolReportPreview = call(async req => {
    requireSignedIn(req);
    const user = (await db.collection('users').doc(req.auth.uid).get()).data();
    if (!user || user.status !== 'active' || !user.schoolId || !['headteacher', 'teacher'].includes(user.role)
      || req.data?.expectedSchoolId !== user.schoolId) fail('permission-denied', 'School report access is required.');
    const reportId = req.data?.reportId;
    if (typeof reportId !== 'string' || !/^[a-f0-9]{64}$/.test(reportId)) fail('invalid-argument', 'Choose a published report.');
    const reportSnap = await schoolRef(user.schoolId).collection('publishedReports').doc(reportId).get();
    const report = reportSnap.data() || {};
    if (!reportSnap.exists || !recordIdValid(report.studentId) || !recordIdValid(report.classId)) fail('not-found', 'The published report was not found.');
    if (user.role === 'teacher' && (!(user.assignedClassIds || []).includes(report.classId) || !(user.formClassIds || []).includes(report.classId))) {
      fail('permission-denied', 'Only the Head Teacher or assigned class/form teacher can review this report.');
    }
    const expectedPath = `schools/${user.schoolId}/published-reports/${report.studentId}/${reportId}.pdf`;
    if (report.storagePath !== expectedPath) fail('data-loss', 'The report location is invalid. Contact the school.');
    const [pdf] = await admin.storage().bucket().file(expectedPath).download();
    if (pdf.length > 5_000_000 || pdf.subarray(0, 5).toString() !== '%PDF-') fail('data-loss', 'The published report PDF is invalid.');
    return { pdfBase64: pdf.toString('base64'), studentId: report.studentId, classId: report.classId,
      term: report.term, year: report.year, filename: `SchoolHub_${report.term}_${report.year}_report.pdf` };
  });

  function linkedStudent(student, id, className) {
    return {
      id,
      name: String(student.name || 'Learner').slice(0, 200),
      admissionId: String(student.admissionId || '').slice(0, 80),
      classId: String(student.classId || ''),
      className: String(className || 'Class not set').slice(0, 120),
      isActive: student.isActive !== false
    };
  }

  const validParentCode = value => {
    if (typeof value !== 'string' || value.length > 200) return null;
    const match = /^([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{40,60})$/.exec(value.trim());
    return match ? { schoolId: match[1], secret: match[2] } : null;
  };

  const createParentPortalInvitation = call(async req => {
    const user = await headTeacher(req);
    const studentId = req.data?.studentId;
    const email = normalizeEmail(req.data?.email);
    if (!recordIdValid(studentId)) fail('invalid-argument', 'Choose a learner.');
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      fail('invalid-argument', 'Enter a valid parent or guardian email address.');
    }
    const secret = crypto.randomBytes(32).toString('base64url');
    const inviteCode = `${user.schoolId}.${secret}`;
    const inviteRef = schoolRef(user.schoolId).collection('parentPortalInvites').doc(hash(secret));
    const studentRef = schoolRef(user.schoolId).collection('students').doc(studentId);
    const schoolDoc = await schoolRef(user.schoolId).get();
    if (!schoolDoc.exists) fail('not-found', 'School record not found.');
    const studentDoc = await studentRef.get();
    if (!studentDoc.exists || studentDoc.data()?.isActive === false) {
      fail('not-found', 'The selected active learner record was not found.');
    }
    const expiresAtMs = Date.now() + 7 * 24 * 60 * 60 * 1000;
    await inviteRef.create({
      email,
      studentId,
      studentName: String(studentDoc.data()?.name || 'Learner').slice(0, 200),
      status: 'pending',
      createdBy: req.auth.uid,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      expiresAtMs
    });
    return { inviteCode, expiresAtMs, studentName: String(studentDoc.data()?.name || 'Learner') };
  });

  const claimParentPortalInvitation = call(async req => {
    requireSignedIn(req);
    const parsed = validParentCode(req.data?.inviteCode);
    if (!parsed) fail('invalid-argument', 'That invitation code is not valid. Check it and try again.');
    const { schoolId, secret } = parsed;
    const email = emailFor(req);
    const inviteRef = schoolRef(schoolId).collection('parentPortalInvites').doc(hash(secret));
    const parentRef = db.collection('users').doc(req.auth.uid);
    const linkRef = schoolRef(schoolId).collection('parentPortalAccess').doc(req.auth.uid);
    return db.runTransaction(async tx => {
      const [inviteSnap, schoolSnap, parentSnap, linkSnap] = await Promise.all([
        tx.get(inviteRef), tx.get(schoolRef(schoolId)), tx.get(parentRef), tx.get(linkRef)
      ]);
      if (!schoolSnap.exists) fail('not-found', 'The school for this invitation could not be found.');
      const invite = inviteSnap.data() || {};
      if (!inviteSnap.exists || invite.status !== 'pending' || Number(invite.expiresAtMs || 0) <= Date.now()) {
        fail('failed-precondition', 'This invitation has expired or has already been used. Ask the school for a new one.');
      }
      if (normalizeEmail(invite.email) !== email) {
        fail('permission-denied', 'This invitation was issued to a different email address. Sign in with that verified email.');
      }
      const current = parentSnap.data() || {};
      const activeMembership = current.schoolId && ['active', 'pending', 'disabled'].includes(current.status);
      if (activeMembership && (current.role !== 'parent' || current.schoolId !== schoolId || current.status !== 'active')) {
        fail('failed-precondition', 'This account already belongs to a school. Use a separate parent email account.');
      }
      const priorIds = Array.isArray(linkSnap.data()?.studentIds) ? linkSnap.data().studentIds : [];
      if (!priorIds.includes(invite.studentId) && priorIds.length >= 20) {
        fail('resource-exhausted', 'This Parent Portal account has reached its learner limit. Contact the school.');
      }
      const studentRef = schoolRef(schoolId).collection('students').doc(invite.studentId);
      const studentSnap = await tx.get(studentRef);
      if (!studentSnap.exists || studentSnap.data()?.isActive === false) {
        fail('failed-precondition', 'The linked learner is no longer active. Contact the school.');
      }
      const now = admin.firestore.FieldValue.serverTimestamp();
      tx.set(parentRef, {
        schoolId,
        role: 'parent',
        status: 'active',
        email,
        displayName: String(req.auth.token?.name || req.auth.token?.display_name || '').slice(0, 200),
        createdAt: current.createdAt || now,
        parentPortalUpdatedAt: now
      }, { merge: true });
      tx.set(linkRef, {
        studentIds: [...new Set([...priorIds, invite.studentId])],
        updatedAt: now,
        ...(linkSnap.exists ? {} : { createdAt: now })
      }, { merge: true });
      tx.update(inviteRef, { status: 'claimed', claimedBy: req.auth.uid, claimedAt: now });
      return { claimed: true, schoolName: String(schoolSnap.data()?.profile?.schoolName || schoolSnap.data()?.name || 'School') };
    });
  });

  const getParentPortalData = call(async req => {
    const parent = await parentMembership(req);
    const school = schoolRef(parent.schoolId);
    const [schoolSnap, linksSnap] = await Promise.all([
      school.get(), school.collection('parentPortalAccess').doc(req.auth.uid).get()
    ]);
    const studentIds = Array.isArray(linksSnap.data()?.studentIds)
      ? [...new Set(linksSnap.data().studentIds.filter(recordIdValid))].slice(0, 20) : [];
    if (!schoolSnap.exists || !studentIds.length) fail('permission-denied', 'No learners are currently linked to this account. Contact the school.');
    const [studentSnaps, classSnap, subjectSnap] = await Promise.all([
      Promise.all(studentIds.map(id => school.collection('students').doc(id).get())),
      school.collection('classes').get(),
      school.collection('subjects').get()
    ]);
    const classRecords = new Map(classSnap.docs.map(doc => [doc.id, doc.data() || {}]));
    const classes = new Map([...classRecords].map(([id, row]) => [id, String(row.name || '')]));
    const subjects = new Map(subjectSnap.docs.map(doc => [doc.id, String(doc.data()?.name || doc.id)]));
    const students = studentSnaps.flatMap((doc, i) => doc.exists
      ? [linkedStudent(doc.data() || {}, studentIds[i], classes.get(doc.data()?.classId))] : []);
    if (!students.length) fail('permission-denied', 'The linked learner records are no longer available. Contact the school.');

    const publicationSnaps = await Promise.all(students.map(student =>
      school.collection('publishedReports').where('studentId', '==', student.id).limit(30).get()));
    const publishedReports = publicationSnaps.flatMap((snapshot, i) => snapshot.docs.flatMap(doc => {
      const report = doc.data() || {};
      if (report.studentId !== students[i].id || !/^[a-f0-9]{64}$/.test(doc.id)) return [];
      return [{ reportId: doc.id, studentId: students[i].id,
        term: String(report.term || '').slice(0, 80), year: String(report.year || '').slice(0, 80) }];
    })).sort((a, b) => `${b.year}${b.term}`.localeCompare(`${a.year}${a.term}`));

    const profile = schoolSnap.data()?.profile || {};
    const year = String(profile.currentYear || '');
    const currentTerm = String(profile.currentTerm || '');
    const attendanceSnap = year
      ? await school.collection('attendance').where('year', '==', year).limit(1200).get()
      : { docs: [] };
    const attendance = [];
    for (const doc of attendanceSnap.docs) {
      const row = doc.data() || {};
      const entries = row.entries && typeof row.entries === 'object' ? row.entries : {};
      for (const pupil of students) {
        const status = entries[pupil.id];
        if (typeof status === 'string' && status) {
          attendance.push({ studentId: pupil.id, date: String(row.date || ''), term: String(row.term || ''), year: String(row.year || year), status: status.slice(0, 30) });
        }
      }
    }
    attendance.sort((a, b) => b.date.localeCompare(a.date));

    const classIds = [...new Set(students.map(student => student.classId).filter(recordIdValid))];
    const gradeSnapshots = await Promise.all(classIds.map(id => school.collection('grades').where('classId', '==', id).limit(200).get()));
    const remarkSnapshots = await Promise.all(classIds.map(id => school.collection('remarks').where('classId', '==', id).limit(200).get()));
    const grades = [];
    const reports = [];
    const appendAcademic = (snapshots, destination, kind) => {
      for (const snapshot of snapshots) for (const doc of snapshot.docs) {
        const row = doc.data() || {};
        const key = decodeURIComponent(doc.id);
        const parts = key.split('__');
        const term = String(parts[1] || '');
        const recordYear = String(parts.slice(2).join('__') || '');
        const entries = row.entries && typeof row.entries === 'object' ? row.entries : {};
        for (const pupil of students) {
          if (String(row.classId || '') !== pupil.classId || !entries[pupil.id] || typeof entries[pupil.id] !== 'object') continue;
          if (kind === 'grades') {
            const scores = entries[pupil.id];
            const classRecord = classRecords.get(pupil.classId) || {};
            const period = classRecord.subjectSets?.[encodeURIComponent(term + '__' + recordYear)];
            const currentPeriod = term === currentTerm && recordYear === year;
            const classLevel = period?.level || (classRecord.subjectSets && !currentPeriod ? 'primary' : classRecord.level || 'primary');
            const selectedIds = Array.isArray(period?.ids) ? period.ids
              : term === currentTerm && recordYear === year && Array.isArray(classRecord.subjectIds) ? classRecord.subjectIds : null;
            const allowed = selectedIds ? new Set(selectedIds) : null;
            const subjectsForPupil = Object.entries(scores).filter(([subjectId]) => !allowed || allowed.has(subjectId)).map(([subjectId, mark]) => ({
              subject: String(subjects.get(subjectId) || subjectId).slice(0, 120),
              classScore: Number.isFinite(Number(mark?.c)) ? Number(mark.c) : null,
              examScore: Number.isFinite(Number(mark?.e)) ? Number(mark.e) : null
            }));
            const gradingPeriod = `${term}__${recordYear}`;
            const savedPreset = profile.gradingWeightsByTerm?.[gradingPeriod];
            const preset = savedPreset || (currentPeriod ? profile.gradingWeightPreset : '') || '50-50';
            destination.push({ studentId: pupil.id, term, year: recordYear,
              classLevel,
              simpleLayout: profile.reportLayout === 'simple',
              classWeight: preset === '30-70' ? 30 : 50,
              examWeight: preset === '30-70' ? 70 : 50,
              subjects: subjectsForPupil });
          } else {
            const report = entries[pupil.id];
            const safeReport = {};
            const classRecord = classRecords.get(pupil.classId) || {};
            const period = classRecord.subjectSets?.[encodeURIComponent(term + '__' + recordYear)];
            const currentPeriod = term === currentTerm && recordYear === year;
            const isEarlyYears = (period?.level || (classRecord.subjectSets && !currentPeriod ? 'primary' : classRecord.level)) === 'early-years';
            for (const field of isEarlyYears ? ['attendance', 'promoted', 'comment'] : ['attendance', 'promoted', 'conduct', 'attitude', 'interest', 'comment']) {
              if (typeof report[field] === 'string' || typeof report[field] === 'number') safeReport[field] = String(report[field]).slice(0, 1000);
            }
            if (isEarlyYears) safeReport.classLevel = 'early-years';
            if (isEarlyYears && report.observations && typeof report.observations === 'object') {
              const observations = {};
              for (const field of ['communication', 'participation', 'independence']) {
                if (typeof report.observations[field] === 'string') observations[field] = report.observations[field].trim().slice(0, 160);
              }
              if (Object.values(observations).some(Boolean)) safeReport.observations = observations;
            }
            if (Object.keys(safeReport).length) destination.push({ studentId: pupil.id, term, year: recordYear, ...safeReport });
          }
        }
      }
    };
    appendAcademic(gradeSnapshots, grades, 'grades');
    appendAcademic(remarkSnapshots, reports, 'reports');

    const financialRows = await Promise.all(students.map(async pupil => {
      const [chargesSnap, accountsSnap, paymentsSnap] = await Promise.all([
        school.collection('pupilCharges').where('studentId', '==', pupil.id).get(),
        school.collection('feeAccounts').where('studentId', '==', pupil.id).get(),
        school.collection('feePayments').where('studentId', '==', pupil.id).get()
      ]);
      const charges = chargesSnap.docs.map(doc => ({ id: doc.id, ...(doc.data() || {}) }));
      const chargeIds = new Set(charges.map(item => item.id));
      const chargeBalance = item => item.cancelled ? 0 : Math.max(0,
        Number(item.baseAmount ?? item.base ?? 0) + Number(item.adjustment || 0) - Number(item.paid || 0));
      const statementLine = item => {
        const due = item.cancelled ? 0 : Math.max(0, Number(item.baseAmount ?? item.base ?? 0) + Number(item.adjustment || 0));
        const paid = Math.min(due, Math.max(0, Number(item.paid || 0)));
        return { studentId: pupil.id, term: String(item.term || '').slice(0, 40), year: String(item.year || '').slice(0, 40),
          itemName: String(item.itemName || 'School fee').slice(0, 100), categoryName: String(item.categoryName || '').slice(0, 80),
          due, paid, balance: chargeBalance(item), cancelled: item.cancelled === true };
      };
      const lines = charges.filter(item => item.isTestData !== true).map(statementLine);
      for (const doc of accountsSnap.docs) {
        if (chargeIds.has(doc.id)) continue;
        const item = doc.data() || {};
        if (item.isTestData === true) continue;
        lines.push(statementLine(item));
      }
      const total = lines.reduce((sum, item) => sum + item.balance, 0);
      const current = lines.filter(item => item.term === currentTerm && item.year === year).reduce((sum, item) => sum + item.balance, 0);
      const receipts = paymentsSnap.docs.map(doc => ({ id: doc.id, ...(doc.data() || {}) }))
        .filter(payment => payment.studentId === pupil.id && payment.isTestData !== true)
        .map(payment => ({ studentId: pupil.id, receipt: String(payment.receipt || '').slice(0, 80),
          amount: Math.max(0, Number(payment.amount || 0)), method: String(payment.method || '').slice(0, 40),
          receivedAt: String(payment.receivedAt || '').slice(0, 30), payer: String(payment.payer || '').slice(0, 120),
          reference: String(payment.reference || '').slice(0, 120), voided: payment.voided === true }))
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
      return { balance: { studentId: pupil.id, totalBalance: total, currentTermBalance: current,
        previousBalance: Math.max(0, total - current), currency: 'GHS' }, lines, receipts };
    }));

    return {
      schoolName: String(profile.schoolName || schoolSnap.data()?.name || 'School'),
      currentTerm,
      currentYear: year,
      students,
      attendance: attendance.slice(0, 600),
      grades: grades.slice(0, 400),
      reports: reports.slice(0, 400),
      publishedReports: publishedReports.slice(0, 200),
      fees: financialRows.map(row => row.balance),
      feeStatementLines: financialRows.flatMap(row => row.lines),
      feeReceipts: financialRows.flatMap(row => row.receipts)
    };
  });

  const getParentPortalOverview = call(async req => {
    const user = await headTeacher(req);
    const school = schoolRef(user.schoolId);
    const [linksSnap, classesSnap] = await Promise.all([
      school.collection('parentPortalAccess').limit(200).get(), school.collection('classes').get()
    ]);
    const classes = new Map(classesSnap.docs.map(doc => [doc.id, String(doc.data()?.name || '')]));
    const linkedParents = await Promise.all(linksSnap.docs.map(async doc => {
      const studentIds = Array.isArray(doc.data()?.studentIds) ? doc.data().studentIds.filter(recordIdValid).slice(0, 20) : [];
      const [accountSnap, studentSnaps] = await Promise.all([
        db.collection('users').doc(doc.id).get(),
        Promise.all(studentIds.map(id => school.collection('students').doc(id).get()))
      ]);
      const linked = studentSnaps.flatMap((snap, i) => snap.exists
        ? [linkedStudent(snap.data() || {}, studentIds[i], classes.get(snap.data()?.classId))] : []);
      if (!linked.length) return null;
      return { uid: doc.id, email: normalizeEmail(accountSnap.data()?.email), students: linked };
    }));
    return { parents: linkedParents.filter(Boolean).sort((a, b) => a.email.localeCompare(b.email)) };
  });

  const getLearnerJourneyStatus = call(async req => {
    const user = await headTeacher(req);
    const studentId = req.data?.studentId;
    if (!recordIdValid(studentId)) fail('invalid-argument', 'Choose a learner.');
    const school = schoolRef(user.schoolId);
    const studentSnap = await school.collection('students').doc(studentId).get();
    if (!studentSnap.exists || studentSnap.data()?.isActive === false) fail('not-found', 'The active learner was not found.');
    const [linksSnap, invitesSnap, reportsSnap, sendsSnap] = await Promise.all([
      school.collection('parentPortalAccess').where('studentIds', 'array-contains', studentId).limit(20).get(),
      school.collection('parentPortalInvites').where('studentId', '==', studentId).limit(30).get(),
      school.collection('publishedReports').where('studentId', '==', studentId).limit(30).get(),
      school.collection('reportEmailSends').where('studentId', '==', studentId).limit(30).get()
    ]);
    const linkedUids = linksSnap.docs.filter(doc => Array.isArray(doc.data()?.studentIds) && doc.data().studentIds.includes(studentId)).map(doc => doc.id);
    const accountSnaps = await Promise.all(linkedUids.map(uid => db.collection('users').doc(uid).get()));
    const linkedParents = accountSnaps.flatMap(snap => snap.exists && snap.data()?.status === 'active' && snap.data()?.schoolId === user.schoolId
      ? [{ email: normalizeEmail(snap.data()?.email) }] : []);
    const now = Date.now();
    const invitations = invitesSnap.docs.map(doc => doc.data() || {}).filter(invite => invite.status === 'pending' && Number(invite.expiresAtMs || 0) > now)
      .map(invite => ({ email: normalizeEmail(invite.email), expiresAtMs: Number(invite.expiresAtMs) }));
    const timestamp = value => typeof value?.toMillis === 'function' ? value.toMillis() : null;
    const publishedReports = reportsSnap.docs.map(doc => ({ term: String(doc.data()?.term || ''), year: String(doc.data()?.year || ''), at: timestamp(doc.data()?.publishedAt) }))
      .sort((a, b) => (b.at || 0) - (a.at || 0));
    const emailHistory = sendsSnap.docs.map(doc => ({ recipient: normalizeEmail(doc.data()?.recipient), state: String(doc.data()?.state || ''),
      at: timestamp(doc.data()?.acceptedAt) || timestamp(doc.data()?.reviewedAt) || timestamp(doc.data()?.createdAt) }))
      .sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 10);
    return { linkedParents, invitations, publishedReports, emailHistory };
  });

  const getReportDeliveryOverview = call(async req => {
    requireSignedIn(req);
    const user = (await db.collection('users').doc(req.auth.uid).get()).data();
    if (!user || user.status !== 'active' || !schoolIdValid(user.schoolId)
      || !['headteacher', 'teacher'].includes(user.role) || req.data?.expectedSchoolId !== user.schoolId) {
      fail('permission-denied', 'School report access is required.');
    }
    const classId = req.data?.classId;
    const studentIds = req.data?.studentIds;
    if (!recordIdValid(classId) || !Array.isArray(studentIds) || studentIds.length < 1 || studentIds.length > 25
      || studentIds.some(id => !recordIdValid(id)) || new Set(studentIds).size !== studentIds.length) {
      fail('invalid-argument', 'Choose up to 25 learners from one class.');
    }
    if (user.role === 'teacher' && (!(user.assignedClassIds || []).includes(classId) || !(user.formClassIds || []).includes(classId))) {
      fail('permission-denied', 'Only the Head Teacher or assigned class/form teacher can review report delivery.');
    }
    const school = schoolRef(user.schoolId);
    const profile = (await school.get()).data()?.profile || {};
    const term = String(profile.currentTerm || '');
    const year = String(profile.currentYear || '');
    if (!term || !year) fail('failed-precondition', 'Set the current school term and year first.');
    const rows = await Promise.all(studentIds.map(async studentId => {
      const reportId = reportIdFor(studentId, term, year);
      const [studentSnap, reportSnap, sendsSnap, linksSnap] = await Promise.all([
        school.collection('students').doc(studentId).get(),
        school.collection('publishedReports').doc(reportId).get(),
        school.collection('reportEmailSends').where('studentId', '==', studentId).limit(30).get(),
        school.collection('parentPortalAccess').where('studentIds', 'array-contains', studentId).limit(20).get()
      ]);
      const student = studentSnap.data() || {};
      if (!studentSnap.exists || student.isActive === false || student.classId !== classId) {
        fail('failed-precondition', 'A selected learner changed class or is unavailable. Refresh Reports.');
      }
      const recipient = normalizeEmail(student.parentEmail);
      const published = reportSnap.exists && reportSnap.data()?.studentId === studentId && reportSnap.data()?.classId === classId;
      const time = value => typeof value?.toMillis === 'function' ? value.toMillis() : Number(value || 0);
      const publishedAt = published ? time(reportSnap.data()?.publishedAt) : 0;
      const sends = sendsSnap.docs.map(doc => doc.data() || {}).filter(send => send.reportId === reportId && normalizeEmail(send.recipient) === recipient)
        .sort((a, b) => time(b.acceptedAt || b.reviewedAt || b.createdAt) - time(a.acceptedAt || a.reviewedAt || a.createdAt));
      const latest = sends[0] || null;
      const parentAccounts = await Promise.all(linksSnap.docs.map(doc => db.collection('users').doc(doc.id).get()));
      const parentLinked = parentAccounts.some(snap => snap.exists && snap.data()?.role === 'parent'
        && snap.data()?.status === 'active' && snap.data()?.schoolId === user.schoolId);
      const emailAt = latest ? time(latest.acceptedAt || latest.reviewedAt || latest.createdAt) : 0;
      const emailState = latest?.state === 'accepted' && publishedAt > emailAt ? 'outdated' : latest ? String(latest.state || '') : '';
      return { studentId, recipient, published, reportId: published ? reportId : '', parentLinked,
        emailState, emailAt };
    }));
    return { term, year, rows };
  });

  const revokeParentPortalLink = call(async req => {
    const user = await headTeacher(req);
    const parentUid = req.data?.parentUid;
    const studentId = req.data?.studentId;
    if (typeof parentUid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(parentUid) || !recordIdValid(studentId)) {
      fail('invalid-argument', 'Choose the parent and learner access to remove.');
    }
    const school = schoolRef(user.schoolId);
    const linkRef = school.collection('parentPortalAccess').doc(parentUid);
    return db.runTransaction(async tx => {
      const [linkSnap, parentSnap] = await Promise.all([tx.get(linkRef), tx.get(db.collection('users').doc(parentUid))]);
      const link = linkSnap.data() || {};
      if (!linkSnap.exists || !Array.isArray(link.studentIds) || !link.studentIds.includes(studentId)) {
        fail('not-found', 'That parent link has already been removed. Refresh the list.');
      }
      const remaining = link.studentIds.filter(id => id !== studentId);
      if (remaining.length) tx.update(linkRef, { studentIds: remaining, updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      else tx.delete(linkRef);
      const parent = parentSnap.data() || {};
      if (!remaining.length && parent.role === 'parent' && parent.schoolId === user.schoolId) {
        tx.update(db.collection('users').doc(parentUid), { status: 'removed', schoolId: '', parentPortalUpdatedAt: admin.firestore.FieldValue.serverTimestamp() });
      }
      return { removed: true };
    });
  });

  return { createParentPortalInvitation, claimParentPortalInvitation, getParentPortalData, getParentPortalOverview, getLearnerJourneyStatus, getReportDeliveryOverview, revokeParentPortalLink, publishParentReportCard, getParentReportCard, getSchoolReportPreview };
}

module.exports = { register };
