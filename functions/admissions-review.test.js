'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { register } = require('./admissions-review');

test('abandoned admissions cleanup removes old partial records and files but keeps recent retries', async () => {
  const records = new Map([['schools/s', {}]]);
  const files = new Set();
  const stamp = value => ({ toDate: () => new Date(value) });
  const now = new Date('2026-12-29T12:00:00Z');
  const old = stamp('2026-12-20T12:00:00Z');
  for (const [id, lastAttemptAt] of [['abandoned', old], ['retried', stamp('2026-12-29T10:00:00Z')]]) {
    records.set(`schools/s/admissionApplications/${id}`, {
      status: 'submission_pending', reference: `SH-${id}`, createdAt: old, lastAttemptAt
    });
    records.set(`schools/s/admissionRequests/${id}`, { appId: id });
    records.set(`schools/s/admissionReferences/SH-${id}`, { appId: id });
    files.add(`schools/s/admission-documents/${id}/partial.pdf`);
  }
  records.set('schools/s/admissionApplications/accepted', { status: 'accepted', createdAt: old });
  const ref = path => ({ path, doc: id => ref(`${path}/${id}`), collection: name => ref(`${path}/${name}`),
    get: async () => snap(path), delete: async () => records.delete(path),
    where: (field, op, value) => query(path, data => op === '==' ? data[field] === value
      : data[field]?.toDate?.() <= value.toDate()),
    getFiles: undefined });
  const snap = path => ({ exists: records.has(path), data: () => records.get(path),
    id: path.split('/').at(-1), ref: ref(path) });
  const query = (path, predicate) => {
    let after = '';
    const q = { orderBy: () => q, limit: () => q, startAfter: cursor => { after = cursor.id; return q; },
      get: async () => {
        const docs = [...records].filter(([key, data]) => key.startsWith(path + '/')
          && !key.slice(path.length + 1).includes('/') && predicate(data)
          && key.split('/').at(-1) > after).sort(([a], [b]) => a.localeCompare(b))
          .map(([key]) => snap(key));
        return { docs, size: docs.length };
      } };
    return q;
  };
  const db = { collection: path => ({ ...ref(path), get: async () => query(path, () => true).get() }),
    runTransaction: async fn => fn({ get: async item => item.get(),
      update: (item, data) => records.set(item.path, { ...records.get(item.path), ...data }) }),
    recursiveDelete: async item => {
      for (const key of records.keys()) if (key === item.path || key.startsWith(item.path + '/')) records.delete(key);
    } };
  const admin = { firestore: { FieldValue: { serverTimestamp: () => stamp(now) },
    Timestamp: { fromDate: stamp } }, storage: () => ({ bucket: () => ({ getFiles: async ({ prefix }) => [[...files]
    .filter(path => path.startsWith(prefix)).map(path => ({ delete: async () => files.delete(path) }))] }) }) };
  const h = register({ onCall: (_options, handler) => handler, onSchedule: (_options, handler) => handler,
    HttpsError: Error, db, admin, now: () => now });
  await h.purgeExpiredAdmissions();
  assert.equal(records.has('schools/s/admissionApplications/abandoned'), false);
  assert.equal(records.has('schools/s/admissionRequests/abandoned'), false);
  assert.equal(records.has('schools/s/admissionReferences/SH-abandoned'), false);
  assert.equal(files.has('schools/s/admission-documents/abandoned/partial.pdf'), false);
  assert.equal(records.has('schools/s/admissionApplications/retried'), true);
  assert.equal(files.has('schools/s/admission-documents/retried/partial.pdf'), true);
  assert.equal(records.has('schools/s/admissionApplications/accepted'), true);
});
