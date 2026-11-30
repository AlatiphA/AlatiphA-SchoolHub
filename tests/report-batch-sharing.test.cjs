const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const start = source.indexOf("let reportShareScope = '';");
const end = source.indexOf('function renderReportsStudentList()', start);

function fixture() {
  const actions = {};
  const entries = {
    innerHTML: '',
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === '.report-share-prepare') return [button('email', 'pupil')];
      if (selector === '.report-share-mark') return [button('', 'pupil')];
      return [];
    }
  };
  function button(channel, id) {
    const key = channel || 'mark';
    return { dataset: { id, channel }, addEventListener(_event, handler) { actions[key] = handler; } };
  }
  const count = { textContent: '' };
  const students = [
    { id: 'pupil', name: 'Learner One', parentEmail: 'parent@example.com', parentPhone: '0243443688', guardianName: 'Parent One' },
    { id: 'other', name: 'Learner Two', parentEmail: '', parentPhone: '' }
  ];
  const calls = [];
  const ctx = {
    DB: { get: () => students }, KEYS: { students: 'students' },
    document: { getElementById: id => id === 'reportShareQueueEntries' ? entries : id === 'reportShareCount' ? count : {} },
    guardianWhatsAppDigits: value => value ? '233' + String(value).slice(1) : '',
    escapeHtml: value => String(value),
    alert: message => { throw Error(message); },
    runReportAction: async (_button, action) => action(),
    generateCommunicationReport: async (studentId, options) => { calls.push({ studentId, options }); return 'ready'; }
  };
  vm.createContext(ctx);
  vm.runInContext('let reportQueueVisibleCount = 30;', ctx);
  vm.runInContext(source.slice(start, end), ctx);
  vm.runInContext("reportShareScope = 'school|class|term'; reportShareSelection.add('pupil'); reportShareSelection.add('other');", ctx);
  const results = students.map(student => ({ student, entries: [{}] }));
  const settings = { currentTerm: 'Term 1', currentYear: '2026/2027', schoolName: 'Example School' };
  return { ctx, entries, count, actions, calls, results, settings };
}

test('batch sharing shows parent contacts, keeps missing contacts unavailable, and does not claim delivery', async () => {
  const f = fixture();
  f.ctx.renderReportShareQueue(f.results, f.settings);
  assert.match(f.entries.innerHTML, /parent@example\.com/);
  assert.match(f.entries.innerHTML, /data-id="other" data-channel="email" disabled/);
  assert.match(f.count.textContent, /2 selected · 0 email accepted/);
  await f.actions.email();
  assert.equal(f.calls[0].studentId, 'pupil');
  assert.equal(f.calls[0].options.recipient, 'parent@example.com');
  assert.match(f.entries.innerHTML, /PDF ready/);
  f.calls[0].options.onResult('shared');
  assert.match(f.entries.innerHTML, /Confirm it was sent/);
  assert.match(f.count.textContent, /0 manually marked sent/);
  f.actions.mark();
  assert.match(f.count.textContent, /1 manually marked sent/);
});

test('batch sharing distinguishes accepted direct email, portal availability and a retry list', () => {
  const f = fixture();
  vm.runInContext("reportDeliveryStatus.set('pupil', { studentId: 'pupil', recipient: 'parent@example.com', published: true, parentLinked: true, emailState: 'accepted' }); reportDeliveryStatus.set('other', { studentId: 'other', recipient: '', published: true, parentLinked: false, emailState: 'needs-review' });", f.ctx);
  f.ctx.renderReportShareQueue(f.results, f.settings);
  assert.match(f.entries.innerHTML, /PDF: published and ready/);
  assert.match(f.entries.innerHTML, /Email: accepted by mail server/);
  assert.match(f.entries.innerHTML, /Parent Portal: published report available/);
  assert.match(f.entries.innerHTML, /Email: failed or unconfirmed/);
  assert.match(f.count.textContent, /1 email accepted · 1 need review/);
});

test('direct batch email uses the published PDF and records acceptance or an explicit retry state', async () => {
  const f = fixture();
  const sent = [];
  f.ctx.currentSchoolId = 'school1';
  f.ctx.crypto = { randomUUID: () => 'request-1' };
  f.ctx.firebase = { functions: () => ({ httpsCallable: name => async data => {
    if (name === 'getSchoolMailStatus') return { data: { configured: true } };
    sent.push(data);
    return { data: { accepted: true } };
  } }) };
  vm.runInContext("reportDeliveryStatus.set('pupil', { studentId: 'pupil', recipient: 'parent@example.com', published: true, reportId: 'published-report', emailState: '' });", f.ctx);
  assert.equal(await f.ctx.sendReportEmailFromQueue(f.results[0], f.settings, 'school|class|term'), 'accepted');
  assert.equal(sent[0].reportId, 'published-report');
  assert.equal(sent[0].recipient, 'parent@example.com');
  assert.equal(f.ctx.reportDeliveryLabels(f.results[0])[1], 'Email: accepted by mail server');
  vm.runInContext("reportDeliveryStatus.set('pupil', { studentId: 'pupil', recipient: 'parent@example.com', published: true, reportId: 'published-report', emailState: '' });", f.ctx);
  f.ctx.firebase = { functions: () => ({ httpsCallable: name => async () => {
    if (name === 'getSchoolMailStatus') return { data: { configured: true } };
    throw Error('mail server unavailable');
  } }) };
  await assert.rejects(f.ctx.sendReportEmailFromQueue(f.results[0], f.settings, 'school|class|term'), /mail server unavailable/);
  assert.match(f.ctx.reportDeliveryLabels(f.results[0])[1], /failed or unconfirmed/);
});
