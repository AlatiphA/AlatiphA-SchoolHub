'use strict';

const crypto = require('node:crypto');
const { classConfigId } = require('./admissions-foundation');

const codePattern = /^[A-F0-9]{32}$/;
const optionPattern = /^[a-f0-9]{64}$/;
const requestPattern = /^[A-Za-z0-9_-]{16,80}$/;
const documentRoles = new Set(['passport_photo', 'birth_certificate', 'previous_report', 'transfer_certificate', 'other']);
const disabilityCategories = new Set(['None', 'Visual', 'Hearing', 'Speech', 'Physical', 'Intellectual', 'Autism',
  'Chronic Health (e.g. Epilepsy)', 'Multiple Disabilities', 'Other']);
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const privateMessage = 'Admissions are not accepting applications at this time.';

function register({ onCall, HttpsError, db, admin, now = () => Date.now() }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const call = fn => onCall({ region: 'us-central1', invoker: 'public', timeoutSeconds: 120, memory: '512MiB' }, fn);
  const schoolRef = id => db.collection('schools').doc(id);
  const text = (value, label, max, required = false) => {
    if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) {
      fail('invalid-argument', `Enter a valid ${label}.`);
    }
    return value.trim();
  };
  const stamp = () => admin.firestore.FieldValue.serverTimestamp();
  const date = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(value + 'T00:00:00Z');
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  const phone = value => {
    const compact = String(value || '').replace(/[\s()-]/g, '');
    const normalized = /^0\d{9}$/.test(compact) ? '+233' + compact.slice(1) : compact;
    if (!/^\+[1-9]\d{8,14}$/.test(normalized)) fail('invalid-argument', 'Enter a valid guardian phone number with country code.');
    return normalized;
  };
  const optionalPhone = value => value ? phone(value) : '';
  const openToday = config => {
    const today = new Date(now()).toISOString().slice(0, 10); // Ghana uses UTC year-round.
    return config.publicEnabled === true && date(config.opensOn) && date(config.closesOn)
      && config.opensOn <= today && today <= config.closesOn;
  };

  async function lookup(code) {
    if (!codePattern.test(code || '')) return null;
    const mapping = await db.collection('admissionPublicCodes').doc(code).get();
    const schoolId = mapping.data()?.schoolId;
    if (!mapping.exists || typeof schoolId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(schoolId)) return null;
    const [school, restriction, configuration] = await Promise.all([
      schoolRef(schoolId).get(), db.collection('schoolAdministration').doc(schoolId).get(),
      schoolRef(schoolId).collection('admissionConfig').doc('main').get()
    ]);
    const settings = configuration.data() || {};
    if (!school.exists || !configuration.exists || settings.publicCode !== code
      || ['deleting', 'deleted'].includes(restriction.data()?.state)
      || ['suspended', 'disabled'].includes(restriction.data()?.accessStatus)) return null;
    return { schoolId, school: school.data() || {}, settings };
  }
  async function resolve(code) {
    const found = await lookup(code);
    return found && openToday(found.settings) ? found : null;
  }

  async function classHasRoom(school, config, read) {
    const capacity = config.capacity;
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1000) return false;
    const [pupils, accepted] = await Promise.all([
      read(school.collection('students').where('classId', '==', config.classId)),
      read(school.collection('admissionApplications').where('status', '==', 'accepted'))
    ]);
    const activeIds = new Set(pupils.docs.filter(doc => doc.data()?.isActive !== false).map(doc => doc.id));
    const acceptedNotEnrolled = accepted.docs.filter(doc => {
      const application = doc.data() || {};
      return application.classId === config.classId && application.academicYear === config.academicYear
        && !activeIds.has(application.studentId || application.enrolledStudentId);
    }).length;
    return activeIds.size + acceptedNotEnrolled < capacity;
  }

  async function openClasses(schoolId, settings) {
    const school = schoolRef(schoolId);
    const configs = await school.collection('admissionClasses').where('academicYear', '==', settings.academicYear).limit(201).get();
    if (configs.size > 200) fail('resource-exhausted', 'Ask the school to review admissions class settings.');
    const rows = await Promise.all(configs.docs.filter(doc => doc.data()?.accepting === true).map(async doc => {
      const config = doc.data(), classId = config.classId;
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(classId || '')
        || doc.id !== classConfigId(settings.academicYear, classId)) return null;
      const cls = await school.collection('classes').doc(classId).get();
      return cls.exists && await classHasRoom(school, config, query => query.get())
        ? { optionCode: doc.id, name: String(cls.data()?.name || '').slice(0, 120) } : null;
    }));
    return rows.filter(row => row?.name);
  }

  const resolveAdmissionPortal = call(async request => {
    const found = await resolve(request.data?.code);
    if (!found) return { available: false, message: privateMessage };
    const classes = await openClasses(found.schoolId, found.settings);
    if (!classes.length) return { available: false, message: privateMessage };
    return { available: true, schoolName: String(found.school.profile?.schoolName || '').slice(0, 200),
      academicYear: found.settings.academicYear, instructions: String(found.settings.publicInstructions || '').slice(0, 1200),
      privacyNotice: String(found.settings.privacyNotice || '').slice(0, 4000),
      privacyVersion: found.settings.privacyVersion, classes };
  });

  const getAdmissionFormBranding = call(async request => {
    const found = await resolve(request.data?.code);
    if (!found) return { available: false, message: privateMessage };
    const profile = found.school.profile || {};
    const clean = (value, max) => typeof value === 'string'
      ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
    const result = { available: true, schoolName: clean(profile.schoolName, 200),
      address: clean(profile.address, 400), phone: clean(profile.phone, 80),
      email: clean(profile.email, 254), privacyVersion: clean(found.settings.privacyVersion, 80),
      privacyNotice: String(found.settings.privacyNotice || '').slice(0, 4000),
      logoDataUrl: '', logoAvailable: false };
    const path = clean(profile.logoStoragePath, 500);
    if (path === `schools/${found.schoolId}/logos/school-logo`) {
      try {
        const file = admin.storage().bucket().file(path);
        const [metadata] = await file.getMetadata();
        if (Number(metadata.size) > 0 && Number(metadata.size) <= 1_500_000) {
          const [bytes] = await file.download();
          let mime = '';
          if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) mime = 'image/png';
          else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = 'image/jpeg';
          else if (['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString())) mime = 'image/gif';
          else if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') mime = 'image/webp';
          else if (bytes.subarray(4, 8).toString() === 'ftyp'
            && ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(bytes.subarray(8, 12).toString())) {
            mime = ['mif1', 'msf1'].includes(bytes.subarray(8, 12).toString()) ? 'image/heif' : 'image/heic';
          }
          if (mime && bytes.length <= 1_500_000) result.logoDataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
        }
      } catch (_) { /* A missing logo must not disclose its private path or block the blank form. */ }
    }
    result.logoAvailable = !!result.logoDataUrl;
    return result;
  });

  function decodeDocuments(input) {
    if (input === undefined) return [];
    if (!Array.isArray(input) || input.length > 5) fail('invalid-argument', 'Choose at most five supporting files.');
    let total = 0;
    return input.map((item, index) => {
      if (!item || !documentRoles.has(item.role) || typeof item.data !== 'string'
        || item.data.length > 2_800_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(item.data)) {
        fail('invalid-argument', 'Choose a supported image or PDF file.');
      }
      const bytes = Buffer.from(item.data, 'base64');
      total += bytes.length;
      if (!bytes.length || bytes.length > 2_000_000 || total > 6_000_000) {
        fail('resource-exhausted', 'Supporting files are too large.');
      }
      let mime = '', extension = '';
      if (bytes.subarray(0, 5).toString() === '%PDF-') { mime = 'application/pdf'; extension = 'pdf'; }
      else if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) { mime = 'image/png'; extension = 'png'; }
      else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) { mime = 'image/jpeg'; extension = 'jpg'; }
      else if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') { mime = 'image/webp'; extension = 'webp'; }
      if (!mime || item.role === 'passport_photo' && !mime.startsWith('image/')
        || item.contentType !== mime) fail('invalid-argument', 'The selected file type does not match its contents.');
      return { role: item.role, index, bytes, mime, extension, hash: digest(bytes) };
    });
  }

  function applicant(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid-argument', 'Complete the application form.');
    const child = input.child || {}, guardian = input.guardian || {}, declaration = input.declaration || {};
    if (declaration.accepted !== true || !/^\d{4}\/\d{4}$/.test(input.academicYear || '')
      || typeof declaration.privacyVersion !== 'string' || !declaration.privacyVersion.trim()) {
      fail('failed-precondition', 'Review the current admissions year and privacy notice before submitting.');
    }
    const dob = text(child.dob, 'date of birth', 10, true);
    if (!date(dob) || dob > new Date(now()).toISOString().slice(0, 10) || dob < '1900-01-01') {
      fail('invalid-argument', 'Enter a valid date of birth.');
    }
    if (!['M', 'F'].includes(child.gender)) fail('invalid-argument', 'Choose the child’s sex.');
    const disabilityCategory = child.disabilityCategory == null || child.disabilityCategory === ''
      ? '' : text(child.disabilityCategory, 'disability category', 80);
    if (disabilityCategory && !disabilityCategories.has(disabilityCategory)) fail('invalid-argument', 'Choose a valid disability category.');
    if (!['mother', 'father', 'guardian', 'other'].includes(guardian.relationship)) {
      fail('invalid-argument', 'Choose the guardian’s relationship to the child.');
    }
    const email = text(guardian.email || '', 'email address', 254).toLowerCase();
    if (email && !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email)) {
      fail('invalid-argument', 'Enter a valid guardian email address.');
    }
    return {
      child: { name: text(child.name, 'child name', 200, true), gender: child.gender, dob,
        previousSchool: text(child.previousSchool || '', 'previous school', 200),
        previousClass: text(child.previousClass || '', 'previous class', 100),
        disabilityCategory, supportDetails: text(child.supportDetails || '', 'support details', 1000) },
      guardian: { name: text(guardian.name, 'guardian name', 200, true), relationship: guardian.relationship,
        phone: phone(guardian.phone), alternativePhone: optionalPhone(guardian.alternativePhone), email,
        address: text(guardian.address, 'residential address', 500, true),
        occupation: text(guardian.occupation || '', 'occupation', 120) },
      declaration: { accepted: true, privacyVersion: declaration.privacyVersion }
    };
  }

  function rateKey(kind, identity, period) { return digest(JSON.stringify([kind, identity, period])); }

  const submitPublicAdmission = call(async request => {
    const input = request.data || {}, code = input.code, optionCode = input.optionCode, requestId = input.requestId;
    if (!codePattern.test(code || '') || !optionPattern.test(optionCode || '') || !requestPattern.test(requestId || '')) {
      fail('invalid-argument', 'Reopen the school admissions link and try again.');
    }
    const files = decodeDocuments(input.documents);
    const found = await lookup(code);
    if (!found) fail('failed-precondition', privateMessage);
    const application = applicant(input.application);
    const fingerprint = digest(JSON.stringify([code, optionCode, application, files.map(file => [file.role, file.hash])]));
    const school = schoolRef(found.schoolId), receiptRef = school.collection('admissionRequests').doc(requestId);
    const appId = crypto.randomUUID(), reference = 'SH-' + crypto.randomBytes(12).toString('hex').toUpperCase();
    const current = now(), hour = Math.floor(current / 3600000), day = Math.floor(current / 86400000);
    const ip = String(request.rawRequest?.ip || 'unavailable').slice(0, 120);
    const buckets = [
      { id: rateKey('ip', code + ':' + ip, hour), max: 8, until: (hour + 2) * 3600000 },
      { id: rateKey('phone', code + ':' + application.guardian.phone, day), max: 3, until: (day + 2) * 86400000 },
      { id: rateKey('school', code, day), max: 200, until: (day + 2) * 86400000 }
    ];
    const initial = await db.runTransaction(async tx => {
      const receipt = await tx.get(receiptRef);
      if (receipt.exists) {
        const saved = receipt.data();
        if (saved.fingerprint !== fingerprint) fail('already-exists', 'This submission request was already used. Start a new application.');
        const existingRef = school.collection('admissionApplications').doc(saved.appId);
        const existing = await tx.get(existingRef);
        if (!existing.exists || existing.data()?.purgeState === 'deleting') {
          fail('failed-precondition', 'This unfinished submission expired. Reopen the school admissions link and start again.');
        }
        if (saved.state === 'pending') tx.update(existingRef, { lastAttemptAt: stamp() });
        return { appId: saved.appId, reference: saved.reference, submitted: saved.state === 'submitted' };
      }
      const [config, classConfig, restriction, ...counters] = await Promise.all([
        tx.get(school.collection('admissionConfig').doc('main')),
        tx.get(school.collection('admissionClasses').doc(optionCode)),
        tx.get(db.collection('schoolAdministration').doc(found.schoolId)),
        ...buckets.map(bucket => tx.get(school.collection('admissionRateLimits').doc(bucket.id)))
      ]);
      const settings = config.data() || {}, selected = classConfig.data() || {};
      if (!config.exists || settings.publicCode !== code || !openToday(settings)
        || ['deleting', 'deleted'].includes(restriction.data()?.state)
        || ['suspended', 'disabled'].includes(restriction.data()?.accessStatus)
        || selected.academicYear !== settings.academicYear || selected.accepting !== true
        || optionCode !== classConfigId(settings.academicYear, selected.classId)) {
        fail('failed-precondition', privateMessage);
      }
      if (input.application.academicYear !== settings.academicYear
        || input.application.declaration.privacyVersion !== settings.privacyVersion) {
        fail('failed-precondition', 'Review the current admissions year and privacy notice before submitting.');
      }
      if (!(await tx.get(school.collection('classes').doc(selected.classId))).exists) fail('failed-precondition', privateMessage);
      if (!await classHasRoom(school, selected, query => tx.get(query))) {
        fail('resource-exhausted', 'This class has no available places right now. Choose another class or contact the school.');
      }
      counters.forEach((snap, index) => { if (Number(snap.data()?.count || 0) >= buckets[index].max) fail('resource-exhausted', 'Too many applications right now. Please try later.'); });
      const appRef = school.collection('admissionApplications').doc(appId);
      tx.create(appRef, { schemaVersion: 1, reference, academicYear: settings.academicYear,
        classId: selected.classId, child: application.child, guardian: application.guardian,
        source: 'online', status: 'submission_pending', documents: [],
        privacyVersion: settings.privacyVersion, declarationAt: stamp(), createdAt: stamp(), lastAttemptAt: stamp() });
      tx.create(school.collection('admissionReferences').doc(reference), { appId, createdAt: stamp() });
      tx.create(receiptRef, { appId, reference, fingerprint, state: 'pending', createdAt: stamp() });
      buckets.forEach((bucket, index) => tx.set(school.collection('admissionRateLimits').doc(bucket.id), {
        count: Number(counters[index].data()?.count || 0) + 1,
        expireAt: admin.firestore.Timestamp.fromMillis(bucket.until)
      }));
      return { appId, reference, submitted: false };
    });
    if (initial.submitted) return { submitted: true, reference: initial.reference };
    const uploaded = [];
    for (const file of files) {
      const storagePath = `schools/${found.schoolId}/admission-documents/${initial.appId}/${file.role}-${file.index}-${file.hash.slice(0, 12)}.${file.extension}`;
      await admin.storage().bucket().file(storagePath).save(file.bytes, { resumable: false,
        metadata: { contentType: file.mime, cacheControl: 'private, no-store', contentDisposition: 'attachment' } });
      uploaded.push({ type: file.role, storagePath, contentType: file.mime, size: file.bytes.length, sha256: file.hash });
    }
    return db.runTransaction(async tx => {
      const [receipt, app] = await Promise.all([
        tx.get(receiptRef), tx.get(school.collection('admissionApplications').doc(initial.appId))
      ]);
      if (!receipt.exists || receipt.data().fingerprint !== fingerprint || !app.exists
        || app.data().reference !== initial.reference) fail('data-loss', 'The application needs staff review. Contact the school.');
      if (receipt.data().state === 'submitted') return { submitted: true, reference: initial.reference };
      if (receipt.data().state !== 'pending' || app.data().status !== 'submission_pending' || app.data().purgeState) {
        fail('data-loss', 'The application needs staff review. Contact the school.');
      }
      tx.update(school.collection('admissionApplications').doc(initial.appId), {
        status: 'submitted', documents: uploaded, submittedAt: stamp()
      });
      tx.update(receiptRef, { state: 'submitted', submittedAt: stamp() });
      tx.create(school.collection('admissionApplications').doc(initial.appId).collection('statusHistory').doc(crypto.randomUUID()), {
        from: 'submission_pending', to: 'submitted', actor: 'public_applicant', at: stamp()
      });
      tx.create(school.collection('admissionAudit').doc(crypto.randomUUID()), {
        action: 'application_submitted', applicationId: initial.appId, actorRole: 'public_applicant', at: stamp()
      });
      return { submitted: true, reference: initial.reference };
    });
  });

  return { resolveAdmissionPortal, getAdmissionFormBranding, submitPublicAdmission };
}

module.exports = { register };
