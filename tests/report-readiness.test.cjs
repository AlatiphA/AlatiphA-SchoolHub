'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync('app-4.js', 'utf8');
const code = app.slice(app.indexOf('function hasReportScore('), app.indexOf('async function requireParentReportAccess('));
const subjects = [{ id: 'literacy', name: 'Literacy' }, { id: 'numeracy', name: 'Numeracy' }, { id: 'arts', name: 'Creative Arts' }];

function context() {
  const messages = [];
  const sandbox = { confirm: message => { messages.push(message); return false; } };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return { sandbox, messages };
}

test('readiness names included subjects and the missing score part', () => {
  const { sandbox, messages } = context();
  const result = { student: { id: 'pupil', name: 'Learner' }, subjectCount: 3,
    entries: [{ subject: subjects[0] }] };
  const readiness = sandbox.reportReadinessFor(result, subjects,
    { literacy: { c: 30, e: 70 }, numeracy: { c: 20 }, arts: { e: 60 } });
  assert.equal(readiness.status, 'incomplete');
  assert.deepEqual(Array.from(readiness.included), ['Literacy']);
  assert.deepEqual(Array.from(readiness.missing), ['Numeracy (Exam)', 'Creative Arts (Class)']);
  assert.equal(sandbox.confirmParentReportCompleteness([result], subjects,
    { pupil: { literacy: { c: 30, e: 70 }, numeracy: { c: 20 }, arts: { e: 60 } } }), false);
  assert.match(messages[0], /Numeracy \(Exam\).*Creative Arts \(Class\)/);
  assert.match(messages[0], /PDF includes Literacy/);
});

test('simple reports require only Exam scores and zero-score learners are not ready', () => {
  const { sandbox } = context();
  const empty = sandbox.reportReadinessFor({ entries: [], subjectCount: 2 }, subjects.slice(0, 2),
    { literacy: { c: 40 } }, true);
  assert.equal(empty.status, 'no-scores');
  assert.deepEqual(Array.from(empty.missing), ['Literacy (Exam)', 'Numeracy (Exam)']);
  const complete = sandbox.reportReadinessFor({ entries: subjects.slice(0, 2).map(subject => ({ subject })), subjectCount: 2 },
    subjects.slice(0, 2), { literacy: { e: 80 }, numeracy: { e: 70 } }, true);
  assert.equal(complete.status, 'ready');
  assert.equal(complete.missing.length, 0);
});

test('partial components need review even without a completed subject; blank is never zero', () => {
  const { sandbox } = context();
  const result = { student: { id: 'pupil', name: 'Learner' }, entries: [], subjectCount: 2 };
  const partial = sandbox.reportReadinessFor(result, subjects.slice(0, 2), { literacy: { c: 0 }, numeracy: { e: 70 } });
  assert.equal(partial.status, 'incomplete');
  assert.equal(partial.enteredComponents, 2);
  assert.deepEqual(Array.from(partial.missing), ['Literacy (Exam)', 'Numeracy (Class)']);
  const blocked = sandbox.reportReadinessFor(result, subjects.slice(0, 2), { literacy: { c: '' }, numeracy: { e: null } });
  assert.equal(blocked.status, 'no-scores');
  assert.equal(blocked.enteredComponents, 0);
});
