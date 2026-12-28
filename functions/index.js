const { onCall: rawOnCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const admin = require('firebase-admin');

admin.initializeApp();
const rawDb = admin.firestore();
const schoolLifecycle = require('./school-lifecycle');
const db = schoolLifecycle ? schoolLifecycle.guardDatabase(rawDb, HttpsError) : rawDb;
const serviceAccess = require('./service-access');
const onCall = serviceAccess ? serviceAccess.wrapOnCall(rawOnCall,{db:rawDb,admin,HttpsError}) : rawOnCall;
const PAYSTACK_SECRET_KEY = defineSecret('PAYSTACK_SECRET_KEY');
// Legacy Paystack verification retains its test environment; new manual purchases use live school entitlements.
const CHECKOUT_TEST_ONLY = true;
const PAYMENT_PROVIDER = 'manual';
const BILLING_MODE = 'live';

function paymentMode() {
  const key = PAYSTACK_SECRET_KEY.value();
  const mode = key.startsWith('sk_test_') ? 'test' : key.startsWith('sk_live_') ? 'live' : '';
  if (!mode || (CHECKOUT_TEST_ONLY && mode !== 'test')) {
    throw new HttpsError('failed-precondition', 'Checkout is configured for test payments only.');
  }
  return mode;
}

const PACKAGES = {
  termly: { credits: 0, amountPesewas: 5000, type: 'reports_term' },
  yearly: { credits: 0, amountPesewas: 12000, type: 'reports_year' },
  attendance: { credits: 0, amountPesewas: 5000, type: 'attendance_term' },
  lifetime: { credits: 0, amountPesewas: 54900, type: 'lifetime_licence' }, // Retained for existing receipts; disabled for new purchases.
  'three-year': { credits: 0, amountPesewas: 34999, type: 'school_licence_3_year' },
  '10': { credits: 10, amountPesewas: 200 },
  '50': { credits: 50, amountPesewas: 1000 },
  '100': { credits: 100, amountPesewas: 2000 },
  '250': { credits: 250, amountPesewas: 5000 },
  '500': { credits: 500, amountPesewas: 10000 },
  '1000': { credits: 1000, amountPesewas: 20000 }
};

function activeSchoolLicence(account, schoolId, mode, now = Date.now()) {
  const legacy = account[mode === 'test' ? 'testLifetimeLicence' : 'lifetimeLicence'];
  if (legacy?.active === true && legacy.schoolId === schoolId) return true;
  const licence = account[mode === 'test' ? 'testSchoolLicence' : 'schoolLicence'];
  return licence?.active === true && licence.schoolId === schoolId
    && typeof licence.expiresAt === 'string' && Number.isFinite(Date.parse(licence.expiresAt)) && Date.parse(licence.expiresAt) > now;
}
function schoolLicenceEnd(start) {
  const date = new Date(start), month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() + 3);
  if (date.getUTCMonth() !== month) date.setUTCDate(0); // 29 February renews through 28 February.
  return date.toISOString();
}

async function getHeadSchool(uid) {
  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists) throw new HttpsError('permission-denied', 'School account not found.');
  const user = snap.data() || {};
  if (user.role !== 'headteacher' || user.status !== 'active' || !user.schoolId) {
    throw new HttpsError('permission-denied', 'Only an active Head Teacher can purchase a school plan or report credits.');
  }
  return { user, schoolId: user.schoolId };
}

async function paystackRequest(path, options = {}) {
  const response = await fetch(`https://api.paystack.co${path}`, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${PAYSTACK_SECRET_KEY.value()}`,
      'Content-Type': 'application/json'
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const json = await response.json();
  if (!response.ok || !json.status) {
    throw new Error(json.message || `Paystack request failed (${response.status})`);
  }
  return json;
}

// Browser callable requests (including CORS preflight) must reach Firebase's
// token validation. Authorization is enforced below using request.auth and role.
exports.initializeReportCreditPurchase = onCall({ invoker: 'public', secrets: [PAYSTACK_SECRET_KEY], region: 'us-central1' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in.');
  if(PAYMENT_PROVIDER!=='paystack')throw new HttpsError('failed-precondition','New Paystack checkout is disabled. Submit a manual payment in Billing & Credits.');
  const { schoolId } = await getHeadSchool(request.auth.uid);
  const mode = paymentMode();
  const packageId = String(request.data?.packageId || '');
  const pack = Object.hasOwn(PACKAGES, packageId) ? PACKAGES[packageId] : null;
  if (!pack) throw new HttpsError('invalid-argument', 'Invalid credit package.');
  if (packageId === 'lifetime') throw new HttpsError('failed-precondition', 'New Lifetime purchases are disabled. Choose the 3-year School Licence.');

  if (pack.type === 'school_licence_3_year') {
    const account = (await db.collection('schools').doc(schoolId).collection('billing').doc('account').get()).data() || {};
    if (activeSchoolLicence(account, schoolId, mode)) {
      throw new HttpsError('already-exists', 'This school already has an active school licence.');
    }
  }

  let attendanceTermKey = null;
  if (pack.type === 'attendance_term') {
    const profile = (await db.collection('schools').doc(schoolId).get()).data()?.profile || {};
    const term = String(profile.currentTerm || '').trim();
    const year = String(profile.currentYear || '').trim();
    if (!['Term 1', 'Term 2', 'Term 3'].includes(term) || !year) throw new HttpsError('failed-precondition', 'Save and sync the school term and academic year in Setup first.');
    attendanceTermKey = encodeURIComponent(JSON.stringify([year, term]));
    const account = (await db.collection('schools').doc(schoolId).collection('billing').doc('account').get()).data() || {};
    if (activeSchoolLicence(account, schoolId, mode) || account[mode === 'test' ? 'testAttendanceTerms' : 'attendanceTerms']?.[attendanceTermKey]?.active) {
      throw new HttpsError('already-exists', 'Attendance is already included for this school term.');
    }
  }
  const email = String(request.auth.token.email || request.data?.email || '').trim();
  if (!email) throw new HttpsError('invalid-argument', 'A valid account email is required for payment.');

  const reference = `SH_${schoolId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`.replace(/[^A-Za-z0-9_.=-]/g, '');
  await db.collection('schools').doc(schoolId).collection('billingTransactions').doc(reference).set({
    reference,
    schoolId,
    uid: request.auth.uid,
    type: pack.type || 'credit_purchase',
    mode,
    packageId,
    credits: pack.credits,
    attendanceTermKey,
    expectedAmountPesewas: pack.amountPesewas,
    currency: 'GHS',
    status: 'initiated',
    createdAt: admin.firestore.FieldValue.serverTimestamp()
  });

  try {
    const result = await paystackRequest('/transaction/initialize', {
      method: 'POST',
      body: {
        email,
        amount: String(pack.amountPesewas),
      currency: 'GHS',
        reference,
        metadata: {
          schoolId,
          uid: request.auth.uid,
          packageId,
          credits: pack.credits
        }
      }
    });

    await db.collection('schools').doc(schoolId).collection('billingTransactions').doc(reference).set({
      accessCode: result.data.access_code,
      authorizationUrl: result.data.authorization_url,
      status: 'payment_pending',
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    return { reference, mode, accessCode: result.data.access_code, authorizationUrl: result.data.authorization_url, credits: pack.credits, amountPesewas: pack.amountPesewas };
  } catch (err) {
    await db.collection('schools').doc(schoolId).collection('billingTransactions').doc(reference).set({
      status: 'initialization_failed',
      error: String(err.message || err).slice(0, 500),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    throw new HttpsError('internal', 'Could not initialize payment. Please try again.');
  }
});

exports.verifyReportCreditPurchase = onCall({ invoker: 'public', secrets: [PAYSTACK_SECRET_KEY], region: 'us-central1' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in.');
  const { schoolId } = await getHeadSchool(request.auth.uid);
  const reference = String(request.data?.reference || '').trim();
  if (!/^[A-Za-z0-9_.=-]{1,200}$/.test(reference)) throw new HttpsError('invalid-argument', 'A valid payment reference is required.');

  const txRef = db.collection('schools').doc(schoolId).collection('billingTransactions').doc(reference);
  const txSnap = await txRef.get();
  if (!txSnap.exists) throw new HttpsError('not-found', 'Payment record not found.');
  const tx = txSnap.data() || {};
  if (tx.uid !== request.auth.uid) throw new HttpsError('permission-denied', 'Payment does not belong to this account.');
  const mode = paymentMode();
  if (tx.mode !== mode) throw new HttpsError('failed-precondition', 'Payment environment does not match.');
  const balanceField = mode === 'test' ? 'testBalance' : 'balance';
  const licenceField = mode === 'test' ? 'testLifetimeLicence' : 'lifetimeLicence';
  const lifetime = tx.type === 'lifetime_licence';
  const schoolLicence = tx.type === 'school_licence_3_year';
  const termLicenceField = mode === 'test' ? 'testSchoolLicence' : 'schoolLicence';
  const attendance = tx.type === 'attendance_term';
  const attendanceField = mode === 'test' ? 'testAttendanceTerms' : 'attendanceTerms';
  if (attendance && (tx.packageId !== 'attendance' || Number(tx.expectedAmountPesewas) !== PACKAGES.attendance.amountPesewas || !tx.attendanceTermKey)) throw new HttpsError('failed-precondition', 'Invalid attendance purchase.');
  if (lifetime && (tx.packageId !== 'lifetime' || Number(tx.expectedAmountPesewas) !== PACKAGES.lifetime.amountPesewas)) {
    throw new HttpsError('failed-precondition', 'Invalid lifetime licence purchase.');
  }

  if (schoolLicence && (tx.packageId !== 'three-year' || Number(tx.expectedAmountPesewas) !== PACKAGES['three-year'].amountPesewas)) throw new HttpsError('failed-precondition', 'Invalid 3-year school licence purchase.');

  if (tx.status === 'credited') {
    const billSnap = await db.collection('schools').doc(schoolId).collection('billing').doc('account').get();
    return { credited: true, mode, lifetime, schoolLicence, attendance, expiresAt: schoolLicence ? billSnap.data()?.[termLicenceField]?.expiresAt : null, balance: Number((billSnap.data() || {})[balanceField] || 0), reference };
  }

  const verified = await paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`);
  const data = verified.data || {};
  const expectedAmount = Number(tx.expectedAmountPesewas || 0);
  const paidAmount = Number(data.amount || 0);
  const success = data.status === 'success' && expectedAmount > 0 && paidAmount === expectedAmount
    && data.currency === 'GHS' && data.reference === reference && data.domain === mode
    && data.metadata?.schoolId === schoolId && data.metadata?.uid === tx.uid;
  if (!success) {
    // Do not overwrite a concurrently credited transaction with a stale response.
    throw new HttpsError('failed-precondition', 'Payment could not be verified for the expected amount.');
  }

  const billRef = db.collection('schools').doc(schoolId).collection('billing').doc('account');
  let newBalance = 0;
  let licenceExpiry = null;
  await db.runTransaction(async t => {
    const [billSnap, latestTx] = await Promise.all([t.get(billRef), t.get(txRef)]);
    const latest = latestTx.data() || {};
    if (latest.status === 'credited') {
      newBalance = Number((billSnap.data() || {})[balanceField] || 0);
      licenceExpiry = (billSnap.data() || {})[termLicenceField]?.expiresAt || null;
      return;
    }
    const current = Number((billSnap.data() || {})[balanceField] || 0);
    newBalance = current + (lifetime || schoolLicence || attendance ? 0 : Number(tx.credits || 0));
    const previousLicence = (billSnap.data() || {})[termLicenceField];
    const licenceStart = schoolLicence ? Math.max(Date.now(), previousLicence?.active === true && previousLicence.schoolId === schoolId ? Date.parse(previousLicence.expiresAt) || 0 : 0) : 0;
    if (schoolLicence) licenceExpiry = schoolLicenceEnd(licenceStart);
    t.set(billRef, {
      [balanceField]: newBalance,
      ...(lifetime ? { [licenceField]: { active: true, schoolId, includesUpdates: true, reference, purchasedAt: admin.firestore.FieldValue.serverTimestamp() } } : {}),
      ...(schoolLicence ? { [termLicenceField]: { active: true, schoolId, durationYears: 3, includesUpdates: true, reference, startsAt: new Date(licenceStart).toISOString(), expiresAt: licenceExpiry, purchasedAt: admin.firestore.FieldValue.serverTimestamp() } } : {}),
      ...(attendance ? { [attendanceField]: { ...((billSnap.data() || {})[attendanceField] || {}), [tx.attendanceTermKey]: { active: true, reference } } } : {}),
      currency: 'GHS',
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    t.set(txRef, {
      status: 'credited',
      paidAmountPesewas: paidAmount,
      paystackTransactionId: data.id || null,
      creditedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  });

  return { credited: true, mode, lifetime, schoolLicence, expiresAt: licenceExpiry, attendance, balance: newBalance, reference };
});

exports.consumeReportCredits = onCall({ invoker: 'public', region: 'us-central1' }, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in.');
  const mode=BILLING_MODE;
  if(request.data?.mode!==mode)throw new HttpsError('failed-precondition','Report billing environment changed. Refresh SchoolHub.');
  const balanceField=mode==='test'?'testBalance':'balance',usageField=mode==='test'?'testBwUsageByTerm':'bwUsageByTerm';
  const userSnap = await db.collection('users').doc(request.auth.uid).get();
  const user = userSnap.data() || {};
  if (!['headteacher', 'teacher'].includes(user.role) || user.status !== 'active' || !user.schoolId) {
    throw new HttpsError('permission-denied', 'Active school users only.');
  }
  const reportClassId=request.data?.classId;
  if(user.role==='teacher'&&(!(user.formClassIds||[]).includes(reportClassId)||!(user.assignedClassIds||[]).includes(reportClassId)))throw new HttpsError('permission-denied','Only assigned class/form teachers can generate parent reports.');
  const schoolId = user.schoolId;
  const count = Number(request.data?.count || 0);
  if (!Number.isInteger(count) || count < 1 || count > 5000) throw new HttpsError('invalid-argument', 'Invalid credit count.');
  const requestId = request.data?.requestId;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{16,100}$/.test(requestId)) throw new HttpsError('invalid-argument', 'Invalid generation request.');

  const billRef = db.collection('schools').doc(schoolId).collection('billing').doc('account');
  const usageRef = db.collection('schools').doc(schoolId).collection('billingUsage').doc(requestId);
  const reportType = request.data?.reportType || 'paid';
  if (!['paid', 'bw-single'].includes(reportType) || (reportType === 'bw-single' && count !== 1)) {
    throw new HttpsError('invalid-argument', 'Invalid report type.');
  }
  let balance = 0;
  let consumed = count;
  let freeRemaining = null;
  let allowanceKey = null;
  let lifetime = false;
  await db.runTransaction(async t => {
    const currentMember=(await t.get(db.collection('users').doc(request.auth.uid))).data()||{};
    if(currentMember.status!=='active'||currentMember.schoolId!==schoolId||!['headteacher','teacher'].includes(currentMember.role))throw new HttpsError('permission-denied','School access changed.');
    if(currentMember.role==='teacher'&&(!(currentMember.formClassIds||[]).includes(reportClassId)||!(currentMember.assignedClassIds||[]).includes(reportClassId)))throw new HttpsError('permission-denied','Form teacher report access changed.');
    const billSnap = await t.get(billRef);
    const usageSnap = await t.get(usageRef);
    const account = billSnap.data() || {};
    const current = Number(account[balanceField] || 0);
    const reportSchool = await t.get(db.collection('schools').doc(schoolId));
    const reportProfile = reportSchool.data()?.profile || {};
    const reportKey = encodeURIComponent(JSON.stringify([reportProfile.currentYear, reportProfile.currentTerm]));
    const reportYear = account[mode === 'test' ? 'testReportYearLicence' : 'reportYearLicence'];
    lifetime = (mode === 'live' && account.complimentaryAccess?.active === true && account.complimentaryAccess.schoolId === schoolId) || activeSchoolLicence(account, schoolId, mode) ||
      (reportYear?.active === true && reportYear.schoolId === schoolId && Date.parse(reportYear.expiresAt) > Date.now()) ||
      account[mode === 'test' ? 'testReportTerms' : 'reportTerms']?.[reportKey]?.active === true;
    const allowances = account[usageField] || {};
    if (reportType === 'bw-single' && !lifetime) {
      const schoolSnap = await t.get(db.collection('schools').doc(schoolId));
      const profile = schoolSnap.data()?.profile || {};
      const term = String(profile.currentTerm || '').trim();
      const year = String(profile.currentYear || '').trim();
      if (!['Term 1', 'Term 2', 'Term 3'].includes(term) || !year) {
        throw new HttpsError('failed-precondition', 'The Head Teacher must save and sync the school term and academic year in Setup first.');
      }
      allowanceKey = encodeURIComponent(JSON.stringify([year, term]));
    }
    if (usageSnap.exists) {
      const usage = usageSnap.data();
      if (usage.uid !== request.auth.uid || usage.count !== count || usage.mode !== mode || (usage.reportType || 'paid') !== reportType) throw new HttpsError('failed-precondition', 'Generation request does not match the original deduction.');
      balance = current;
      consumed = usage.consumed ?? usage.count;
      allowanceKey = usage.allowanceKey || allowanceKey;
      freeRemaining = allowanceKey ? Math.max(0, 10 - Number(allowances[allowanceKey] || 0)) : null;
      return;
    }
    const used = allowanceKey ? Math.max(0, Number(allowances[allowanceKey] || 0)) : 0;
    consumed = lifetime || (reportType === 'bw-single' && used < 10) ? 0 : count;
    if (current < consumed) throw new HttpsError('failed-precondition', `Not enough report credits. You have ${current}.`);
    balance = current - consumed;
    const update = { [balanceField]: balance, updatedAt: admin.firestore.FieldValue.serverTimestamp() };
    if (allowanceKey) {
      const nextUsed = used + (consumed === 0 ? 1 : 0);
      update[usageField] = { ...allowances, [allowanceKey]: nextUsed };
      freeRemaining = Math.max(0, 10 - nextUsed);
    }
    t.set(billRef, update, { merge: true });
    t.set(usageRef, {
      uid: request.auth.uid,
      schoolId,
      count,
      consumed,
      reportType,
      allowanceKey,
      mode,
      action: 'report_card_generation',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
  });
  return { balance, consumed, freeRemaining, allowanceKey, lifetime, mode };
});

const safetyModule = require('./safety');
if (safetyModule) Object.assign(exports, safetyModule.register({onCall, HttpsError, db, admin}));
const feesModule = require('./fees');
if (feesModule) Object.assign(exports, feesModule.register({onCall, HttpsError, db}));
const teacherLifecycle = require('./teacher-lifecycle');
if (teacherLifecycle) Object.assign(exports, teacherLifecycle.register({onCall, HttpsError, db, admin}));const notificationsModule = require('./notifications');
if (notificationsModule) Object.assign(exports, notificationsModule.register({onCall, HttpsError, db, admin}));

const schoolOperationsModule = require('./school-operations');
if (schoolOperationsModule) Object.assign(exports,schoolOperationsModule.register({onCall,HttpsError,db,admin}));

const accountSecurityModule = require('./account-security');
if (accountSecurityModule) Object.assign(exports, accountSecurityModule.register({onCall,HttpsError,db,admin}));

const weeklySupervisionModule = require('./weekly-supervision');
if (weeklySupervisionModule) Object.assign(exports,weeklySupervisionModule.register({onCall,HttpsError,db}));

const privateImagesModule=require('./private-images');
if(privateImagesModule){const {onObjectFinalized,onObjectMetadataUpdated}=require('firebase-functions/v2/storage');Object.assign(exports,privateImagesModule.register({db,admin,HttpsError,onCall,onObjectFinalized,onObjectMetadataUpdated}));}

const schoolRegistrationModule=require('./school-registration');
if(schoolRegistrationModule)Object.assign(exports,schoolRegistrationModule.register({onCall,HttpsError,db,admin}));

const pushMessaging=require("./push-messaging");
if(pushMessaging)Object.assign(exports,pushMessaging.register({onCall,HttpsError,db,admin,onDocumentWritten:require("firebase-functions/v2/firestore").onDocumentWritten}));

const ownerAdmin=require("./owner-admin");
if(ownerAdmin)Object.assign(exports,ownerAdmin.register({onCall,HttpsError,db,admin,checkoutTestOnly:CHECKOUT_TEST_ONLY}));

if(schoolLifecycle)Object.assign(exports,schoolLifecycle.register({onCall,HttpsError,db:rawDb,admin,onDocumentWritten:require('firebase-functions/v2/firestore').onDocumentWritten}));

const manualPayments=require('./manual-payments');
if(manualPayments)Object.assign(exports,manualPayments.register({onCall,HttpsError,db,admin,packages:PACKAGES,schoolLicenceEnd}));

const ownerAccess = require('./owner-access');
if(ownerAccess)Object.assign(exports,ownerAccess.register({onCall:rawOnCall,onDocumentWritten:require('firebase-functions/v2/firestore').onDocumentWritten,HttpsError,db:rawDb,admin}));

const parentPortal = require('./parent-portal');
if(parentPortal)Object.assign(exports,parentPortal.register({onCall,HttpsError,db,admin}));
const parentChat = require('./parent-chat');
if(parentChat)Object.assign(exports,parentChat.register({onCall,HttpsError,db,admin}));
const absenceFollowUp = require('./absence-followup');
if(absenceFollowUp)Object.assign(exports,absenceFollowUp.register({onCall,HttpsError,db,admin}));
const supportChat = require('./support-chat');
if(supportChat)Object.assign(exports,supportChat.register({onCall,HttpsError,db,admin}));

const schoolMailKey = defineSecret('SCHOOLHUB_MAIL_KEY');
const communicationsMail = require('./communications-mail');
if(communicationsMail)Object.assign(exports,communicationsMail.register({onCall,HttpsError,db,admin,mailKey:schoolMailKey}));
const completeBackup = require('./complete-backup');
if (completeBackup) Object.assign(exports, completeBackup.register({ onCall, onRequest, HttpsError, db, admin }));
const admissionsFoundation = require('./admissions-foundation');
if (admissionsFoundation) Object.assign(exports, admissionsFoundation.register({ onCall, HttpsError, db, admin }));
const admissionsPublic = require('./admissions-public');
if (admissionsPublic) Object.assign(exports, admissionsPublic.register({ onCall, HttpsError, db, admin }));
const admissionsReview = require('./admissions-review');
if (admissionsReview) Object.assign(exports, admissionsReview.register({
  onCall, onSchedule: require('firebase-functions/v2/scheduler').onSchedule,
  HttpsError, db, maintenanceDb: rawDb, admin
}));
