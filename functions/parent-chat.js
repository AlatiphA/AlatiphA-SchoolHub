'use strict';

function register({ onCall, HttpsError, db, admin }) {
  const call = handler => onCall({ region: 'us-central1', invoker: 'public', timeoutSeconds: 60 }, handler);
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const email = value => String(value || '').trim().toLowerCase();
  const time = value => typeof value?.toMillis === 'function' ? value.toMillis() : Number(value || 0);
  const unread = (chat, key, legacyUnread) => Number.isFinite(chat?.[key])
    ? Math.max(0, Math.min(999, Math.floor(chat[key]))) : (legacyUnread ? 1 : 0);

  async function member(req) {
    if (!req.auth) fail('unauthenticated', 'Sign in to chat with your school.');
    if (req.auth.token?.email_verified !== true) fail('failed-precondition', 'Verify your email before using chat.');
    const user = (await db.collection('users').doc(req.auth.uid).get()).data();
    if (!user || user.status !== 'active' || !validId(user.schoolId) || !['headteacher', 'teacher', 'parent'].includes(user.role)) {
      fail('permission-denied', 'An active school or parent account is required.');
    }
    if (user.role === 'parent' && email(user.email) !== email(req.auth.token?.email)) {
      fail('permission-denied', 'Sign in with the verified parent email linked to this school.');
    }
    if (user.role !== 'parent' && req.data?.expectedSchoolId !== user.schoolId) {
      fail('failed-precondition', 'Your school changed. Reopen chat and try again.');
    }
    return user;
  }

  async function conversation(req) {
    const user = await member(req);
    const studentId = req.data?.studentId;
    const parentUid = user.role === 'parent' ? req.auth.uid : req.data?.parentUid;
    if (!validId(studentId) || !validId(parentUid)) fail('invalid-argument', 'Choose a linked learner and parent.');
    const school = db.collection('schools').doc(user.schoolId);
    const [studentSnap, linkSnap, parentSnap] = await Promise.all([
      school.collection('students').doc(studentId).get(),
      school.collection('parentPortalAccess').doc(parentUid).get(),
      db.collection('users').doc(parentUid).get()
    ]);
    const student = studentSnap.data() || {};
    const parent = parentSnap.data() || {};
    if (!studentSnap.exists || student.isActive === false || !validId(student.classId)
      || !linkSnap.exists || !Array.isArray(linkSnap.data()?.studentIds) || !linkSnap.data().studentIds.includes(studentId)
      || !parentSnap.exists || parent.role !== 'parent' || parent.status !== 'active' || parent.schoolId !== user.schoolId) {
      fail('permission-denied', 'This parent and learner are not currently linked. Refresh Parent Portal access.');
    }
    if (user.role === 'teacher' && !(Array.isArray(user.assignedClassIds) && user.assignedClassIds.includes(student.classId))) {
      fail('permission-denied', 'Only staff assigned to this learner’s current class can chat.');
    }
    const ref = school.collection('parentChats').doc(`${parentUid}__${studentId}`);
    return { user, parentUid, studentId, student, parent, ref };
  }

  const listParentChats = call(async req => {
    const user = await member(req);
    const school = db.collection('schools').doc(user.schoolId);
    if (user.role === 'parent') {
      const link = await school.collection('parentPortalAccess').doc(req.auth.uid).get();
      const ids = Array.isArray(link.data()?.studentIds) ? link.data().studentIds.filter(validId).slice(0, 20) : [];
      const rows = await Promise.all(ids.map(async studentId => {
        const [studentSnap, chatSnap] = await Promise.all([
          school.collection('students').doc(studentId).get(),
          school.collection('parentChats').doc(`${req.auth.uid}__${studentId}`).get()
        ]);
        if (!studentSnap.exists || studentSnap.data()?.isActive === false) return null;
        const chat = chatSnap.data() || {};
        return { studentId, studentName: String(studentSnap.data()?.name || 'Learner').slice(0, 200),
          parentUid: req.auth.uid, lastMessage: String(chat.lastMessage || '').slice(0, 100), updatedAt: time(chat.updatedAt),
          unreadCount: unread(chat, 'parentUnread', Boolean(chat.lastSenderUid && chat.lastSenderUid !== req.auth.uid)) };
      }));
      return { chats: rows.filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt) };
    }
    const [chatSnapshot, linkSnapshot] = await Promise.all([
      school.collection('parentChats').orderBy('updatedAt', 'desc').limit(200).get(),
      school.collection('parentPortalAccess').limit(200).get()
    ]);
    const existing = new Map(chatSnapshot.docs.map(doc => [doc.id, doc.data() || {}]));
    const pairsById = new Map();
    for (const doc of chatSnapshot.docs) {
      const chat = doc.data() || {};
      if (validId(chat.parentUid) && validId(chat.studentId)) {
        pairsById.set(`${chat.parentUid}__${chat.studentId}`, { parentUid: chat.parentUid, studentId: chat.studentId });
      }
    }
    for (const doc of linkSnapshot.docs) {
      for (const studentId of (Array.isArray(doc.data()?.studentIds) ? doc.data().studentIds : []).filter(validId)) {
        const key = `${doc.id}__${studentId}`;
        if (!pairsById.has(key) && pairsById.size < 400) pairsById.set(key, { parentUid: doc.id, studentId });
      }
    }
    const pairs = [...pairsById.values()];
    const studentCache = new Map(), parentCache = new Map(), linkCache = new Map();
    const cached = (map, key, read) => {
      if (!map.has(key)) map.set(key, read());
      return map.get(key);
    };
    const rows = await Promise.all(pairs.map(async ({ parentUid, studentId }) => {
      const [studentSnap, parentSnap, linkSnap] = await Promise.all([
        cached(studentCache, studentId, () => school.collection('students').doc(studentId).get()),
        cached(parentCache, parentUid, () => db.collection('users').doc(parentUid).get()),
        cached(linkCache, parentUid, () => school.collection('parentPortalAccess').doc(parentUid).get())
      ]);
      const student = studentSnap.data() || {};
      const parent = parentSnap.data() || {};
      if (!studentSnap.exists || student.isActive === false || !parentSnap.exists || parent.role !== 'parent'
        || parent.status !== 'active' || parent.schoolId !== user.schoolId
        || !Array.isArray(linkSnap.data()?.studentIds) || !linkSnap.data().studentIds.includes(studentId)
        || (user.role === 'teacher' && !(Array.isArray(user.assignedClassIds) && user.assignedClassIds.includes(student.classId)))) return null;
      const chat = existing.get(`${parentUid}__${studentId}`) || {};
      return { studentId, studentName: String(student.name || 'Learner').slice(0, 200),
        parentUid, parentEmail: String(parent.email || '').slice(0, 254),
        lastMessage: String(chat.lastMessage || '').slice(0, 100), updatedAt: time(chat.updatedAt),
        unreadCount: unread(chat, 'schoolUnread', chat.lastSenderUid === parentUid) };
    }));
    return { chats: rows.filter(Boolean).sort((a, b) => b.updatedAt - a.updatedAt || a.studentName.localeCompare(b.studentName)) };
  });

  const getParentChat = call(async req => {
    const chat = await conversation(req);
    const [threadSnap, snapshot] = await Promise.all([
      chat.ref.get(), chat.ref.collection('messages').orderBy('createdAt', 'desc').limit(100).get()
    ]);
    if (threadSnap.exists) await db.runTransaction(async tx => {
      const current = await tx.get(chat.ref);
      const newestSeen = Math.max(0, ...snapshot.docs.map(doc => Number(doc.data()?.createdAtMs || 0)));
      if (current.exists && snapshot.docs.length && (!newestSeen || newestSeen >= Number(threadSnap.data()?.lastSentAtMs || 0)) && current.data()?.lastSentAtMs === threadSnap.data()?.lastSentAtMs && current.data()?.lastSenderUid === threadSnap.data()?.lastSenderUid) tx.set(chat.ref, { [chat.user.role === 'parent' ? 'parentUnread' : 'schoolUnread']: 0, [chat.user.role === 'parent' ? 'parentReadAtMs' : 'schoolReadAtMs']: Number(threadSnap.data()?.lastSentAtMs || 0) }, { merge:true });
    });
    return { schoolId: chat.user.schoolId, studentId: chat.studentId, studentName: String(chat.student.name || 'Learner').slice(0, 200),
      parentUid: chat.parentUid, parentEmail: String(chat.parent.email || '').slice(0, 254), hasThread: threadSnap.exists,
      recipientReadAtMs: Number(threadSnap.data()?.[chat.user.role === 'parent' ? 'schoolReadAtMs' : 'parentReadAtMs'] || 0),
      messages: snapshot.docs.reverse().map(doc => {
        const row = doc.data() || {};
        return { id: doc.id, text: String(row.text || '').slice(0, 2000), senderUid: String(row.senderUid || ''),
          senderName: String(row.senderName || '').slice(0, 120), createdAt: time(row.createdAt), createdAtMs: Number(row.createdAtMs || 0) };
      }) };
  });

  const sendParentChatMessage = call(async req => {
    const chat = await conversation(req);
    const text = String(req.data?.text || '').trim();
    if (!text || text.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) {
      fail('invalid-argument', 'Enter a message of up to 2,000 characters.');
    }
    const now = Date.now();
    const clientMessageId = req.data?.clientMessageId;
    if (clientMessageId !== undefined && !validId(clientMessageId)) fail('invalid-argument', 'Invalid message retry ID.');
    const messageRef = clientMessageId ? chat.ref.collection('messages').doc(`${req.auth.uid}_${clientMessageId}`) : chat.ref.collection('messages').doc();
    await db.runTransaction(async tx => {
      const school = db.collection('schools').doc(chat.user.schoolId);
      const [prior, currentLink, currentStudent] = await Promise.all([
        tx.get(chat.ref),
        tx.get(school.collection('parentPortalAccess').doc(chat.parentUid)),
        tx.get(school.collection('students').doc(chat.studentId))
      ]);
      const existing = clientMessageId ? await tx.get(messageRef) : null;
      if (existing?.exists) {
        if (existing.data()?.senderUid !== req.auth.uid || existing.data()?.text !== text) fail('already-exists', 'This retry ID belongs to another message.');
        return;
      }
      if (!Array.isArray(currentLink.data()?.studentIds) || !currentLink.data().studentIds.includes(chat.studentId)
        || !currentStudent.exists || currentStudent.data()?.isActive === false
        || currentStudent.data()?.classId !== chat.student.classId) {
        fail('failed-precondition', 'This learner link or class changed. Refresh chat before sending.');
      }
      const previous = prior.data() || {};
      if (previous.lastSenderUid === req.auth.uid && now - Number(previous.lastSentAtMs || 0) < 2000) {
        fail('resource-exhausted', 'Wait a moment before sending another message.');
      }
      const unreadKey = chat.user.role === 'parent' ? 'schoolUnread' : 'parentUnread';
      const legacyUnread = chat.user.role === 'parent'
        ? previous.lastSenderUid === chat.parentUid
        : Boolean(previous.lastSenderUid && previous.lastSenderUid !== chat.parentUid);
      tx.set(chat.ref, { studentId: chat.studentId, parentUid: chat.parentUid,
        parentEmail: email(chat.parent.email), studentName: String(chat.student.name || 'Learner').slice(0, 200),
        classId: chat.student.classId, lastMessage: text.slice(0, 100), lastSenderUid: req.auth.uid,
        lastSentAtMs: now, [unreadKey]: Math.min(999, unread(previous, unreadKey, legacyUnread) + 1),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        ...(prior.exists ? {} : { createdAt: admin.firestore.FieldValue.serverTimestamp() }) }, { merge: true });
      tx.create(messageRef, { senderUid: req.auth.uid, senderRole: chat.user.role,
        senderName: String(chat.user.displayName || req.auth.token?.name || chat.user.email || chat.user.role).slice(0, 120),
        text, createdAtMs: now, createdAt: admin.firestore.FieldValue.serverTimestamp() });
    });
    return { sent: true, id: messageRef.id };
  });

  return { listParentChats, getParentChat, sendParentChatMessage };
}

module.exports = { register };
