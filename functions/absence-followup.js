'use strict';

const crypto = require('node:crypto');
const {validDate,activeAttendanceDate} = require('./attendance-date');

function register({ onCall, HttpsError, db, admin }) {
  const call = handler => onCall({ region:'us-central1', invoker:'public', timeoutSeconds:90 }, handler);
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const followUpId = (studentId, term, year, date) => crypto.createHash('sha256').update([studentId,term,year,date].join('\u0000')).digest('hex');
  async function member(req) {
    if (!req.auth) fail('unauthenticated', 'Sign in to review absences.');
    if (req.auth.token?.email_verified !== true) fail('failed-precondition', 'Verify your email first.');
    const user = (await db.collection('users').doc(req.auth.uid).get()).data() || {};
    if (!validId(user.schoolId) || user.status !== 'active' || !['headteacher','teacher'].includes(user.role))
      fail('permission-denied', 'An active school staff account is required.');
    if (req.data?.expectedSchoolId !== user.schoolId) fail('failed-precondition', 'Your school changed. Reopen Attendance.');
    return user;
  }
  const permitted = (user, classId) => user.role === 'headteacher'
    || (Array.isArray(user.assignedClassIds) && user.assignedClassIds.includes(classId));
  const currentPeriod = school => {
    const profile = school.data()?.profile || {};
    const term = String(profile.currentTerm || ''), year = String(profile.currentYear || '');
    if (!term || !year) fail('failed-precondition', 'Set the current school term and year in Setup first.');
    return { term, year };
  };
  const attendanceRef = (school, classId, term, year, date) =>
    school.collection('attendance').doc(encodeURIComponent(`${classId}__${term}__${year}__${date}`));

  const listAbsenceFollowUps = call(async req => {
    const user = await member(req), date = req.data?.date;
    if (!validDate(date)) fail('invalid-argument', 'Choose a valid attendance date.');
    const school = db.collection('schools').doc(user.schoolId);
    const [schoolSnap, studentSnap] = await Promise.all([school.get(), school.collection('students').get()]);
    const {term,year} = currentPeriod(schoolSnap);
    const calendar = (await school.collection('schoolCalendar').doc(encodeURIComponent(`${term}__${year}__${date}`)).get()).data();
    if (!activeAttendanceDate(schoolSnap.data()?.profile||{},term,year,date,calendar).allowed)
      fail('failed-precondition', 'Choose an open school day within the active term.');
    const students = studentSnap.docs.filter(doc => doc.data()?.isActive !== false && validId(doc.data()?.classId)
      && permitted(user, doc.data().classId));
    const classIds = [...new Set(students.map(doc => doc.data().classId))];
    const marks = new Map();
    for (let i=0; i<classIds.length; i+=20) {
      await Promise.all(classIds.slice(i,i+20).map(async classId => {
        const snap = await attendanceRef(school,classId,term,year,date).get();
        marks.set(classId,snap.data()?.entries || {});
      }));
    }
    const absent = students.filter(doc => String(marks.get(doc.data().classId)?.[doc.id] || '').trim().toUpperCase() === 'A');
    const rows = [];
    for (let i=0; i<absent.length && rows.length<500; i+=20) {
      const batch = await Promise.all(absent.slice(i,i+20).map(async doc => {
        const student = doc.data() || {};
        const id = followUpId(doc.id,term,year,date);
        const [followSnap, linksSnap] = await Promise.all([
          school.collection('absenceFollowUps').doc(id).get(),
          school.collection('parentPortalAccess').where('studentIds','array-contains',doc.id).limit(10).get()
        ]);
        const parentUids = linksSnap.docs.filter(link => validId(link.id)).map(link => link.id);
        const parents = (await Promise.all(parentUids.map(uid => db.collection('users').doc(uid).get())))
          .filter(account => account.exists && account.data()?.role === 'parent' && account.data()?.status === 'active'
            && account.data()?.schoolId === user.schoolId)
          .map(account => ({uid:account.id,email:String(account.data()?.email || '').slice(0,254)}));
        const follow = followSnap.data() || {};
        return {studentId:doc.id,studentName:String(student.name || 'Learner').slice(0,200),classId:student.classId,
          date,term,year,parents,status:['needed','awaiting','closed'].includes(follow.status)?follow.status:'needed',
          contactMethod:String(follow.contactMethod || 'none'),response:String(follow.response || '').slice(0,1500),
          updatedBy:String(follow.updatedBy || '').slice(0,120),updatedAt:Number(follow.updatedAtMs || 0)};
      }));
      rows.push(...batch);
    }
    return {term,year,date,rows:rows.slice(0,500).sort((a,b)=>a.studentName.localeCompare(b.studentName)),truncated:absent.length>500};
  });

  const saveAbsenceFollowUp = call(async req => {
    const user = await member(req), {studentId,date,status,contactMethod} = req.data || {};
    const response = String(req.data?.response || '').trim();
    if (!validId(studentId) || !validDate(date)) fail('invalid-argument', 'Choose a learner and valid absence date.');
    if (!['needed','awaiting','closed'].includes(status) || !['none','parent-chat','phone','email','in-person'].includes(contactMethod))
      fail('invalid-argument', 'Choose a follow-up status and contact method.');
    if (response.length>1500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(response))
      fail('invalid-argument', 'Keep the response under 1,500 characters.');
    if (status==='closed' && !response) fail('invalid-argument', 'Record the parent response or resolution before closing.');
    const school = db.collection('schools').doc(user.schoolId), studentRef = school.collection('students').doc(studentId);
    const [schoolSnap, studentSnap] = await Promise.all([school.get(),studentRef.get()]);
    const {term,year} = currentPeriod(schoolSnap), student = studentSnap.data() || {};
    const calendarRef = school.collection('schoolCalendar').doc(encodeURIComponent(`${term}__${year}__${date}`));
    const calendarSnap = await calendarRef.get();
    if (!activeAttendanceDate(schoolSnap.data()?.profile||{},term,year,date,calendarSnap.data()).allowed)
      fail('failed-precondition', 'Choose an open school day within the active term.');
    if (!studentSnap.exists || student.isActive === false || !validId(student.classId) || !permitted(user,student.classId))
      fail('permission-denied', 'This learner is no longer in your assigned class.');
    const markRef = attendanceRef(school,student.classId,term,year,date);
    const recordRef = school.collection('absenceFollowUps').doc(followUpId(studentId,term,year,date));
    const eventRef = recordRef.collection('events').doc();
    const now = Date.now(), actor = String(user.displayName || user.email || req.auth.uid).slice(0,120);
    await db.runTransaction(async tx => {
      const [freshSchool,freshStudent,markSnap,freshCalendar] = await Promise.all([tx.get(school),tx.get(studentRef),tx.get(markRef),tx.get(calendarRef)]);
      const period = currentPeriod(freshSchool), currentStudent = freshStudent.data() || {};
      if (!activeAttendanceDate(freshSchool.data()?.profile||{},term,year,date,freshCalendar.data()).allowed
        || period.term!==term || period.year!==year || !freshStudent.exists || currentStudent.isActive===false
        || currentStudent.classId!==student.classId || String(markSnap.data()?.entries?.[studentId] || '').trim().toUpperCase()!=='A')
        fail('failed-precondition', 'The confirmed absence, class, or term changed. Refresh before saving.');
      const value = {studentId,classId:student.classId,term,year,date,status,contactMethod,response,updatedAtMs:now,
        updatedAt:admin.firestore.FieldValue.serverTimestamp(),updatedBy:actor,updatedByUid:req.auth.uid};
      tx.set(recordRef,value,{merge:true});
      tx.create(eventRef,{status,contactMethod,response,atMs:now,at:admin.firestore.FieldValue.serverTimestamp(),by:actor,byUid:req.auth.uid});
    });
    return {saved:true,status,updatedAt:now};
  });

  return {listAbsenceFollowUps,saveAbsenceFollowUp};
}

module.exports = {register};
