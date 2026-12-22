const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const start = source.indexOf('let preparedReportUrl = null;');
const end = source.indexOf('function reportGenerationProgress(', start);

function fixture(share) {
  let downloaded = false;
  let renderedBlob = null;
  const nodes = new Map();
  for (const selector of ['.prepared-report-name', '[data-report-share]', '[data-report-note]', '[data-report-error]', '[data-report-compose]', '[data-report-download]', '[data-report-open]', '[data-report-close]', '[data-report-review]', '[data-report-reviewed]', '[data-report-scale]', '[data-report-scale-bands]', '[data-report-scale-note]', '[data-report-recipient]', '[data-report-pdf]', '[data-report-readiness]', '[data-report-publish]', '[data-report-publish-status]', '[data-report-email]', '[data-report-email-preview]']) {
    nodes.set(selector, {
      hidden: selector === '[data-report-share]' || selector === '[data-report-error]' || selector === '[data-report-compose]',
      addEventListener(event, listener) { this[event] = listener; },
      removeAttribute() {}, focus() {}
    });
  }
  nodes.get('[data-report-download]').click = () => { downloaded = true; };
  const overlay = {
    querySelector: selector => nodes.get(selector),
    setAttribute() {}, addEventListener() {}, remove() { this.removed = true; }
  };
  const results = [];
  const ctx = {
    URL: { revokeObjectURL() {} },
    document: { createElement: () => overlay, getElementById: () => null, activeElement: { focus() {} }, body: { appendChild() {} } },
    navigator: { share },
    window: { SchoolHubPdfPreview: { mount(blob) { renderedBlob = blob; return { destroy() {} }; } } },
    guardianWhatsAppDigits: value => String(value || ''),
    setTimeout: () => 0,
    console: { warn() {} },
    currentSchoolId: 'school-1',
    canPrintClassReports: () => true,
    escapeHtml: value => String(value),
    GRADE_BANDS: [{ min: 80, grade: 1 }, { min: 0, grade: 9 }],
    WAEC_STYLE_BANDS: [{ min: 80, max: 100, grade: 1, label: 'Highest' }],
    EARLY_YEARS_BANDS: [{ min: 80, max: 100, grade: 'A', label: 'Excellent' }],
    firebase: { functions: () => ({ httpsCallable: () => async () => ({ data: { configured: true, from: 'school@example.com' } }) }) }
  };
  vm.createContext(ctx);
  vm.runInContext(source.slice(start, end), ctx);
  return { ctx, nodes, overlay, results, get downloaded() { return downloaded; }, get renderedBlob() { return renderedBlob; } };
}

test('a rejected mobile or PC file share offers a PDF-only retry and parent WhatsApp draft', async () => {
  const calls = [];
  const f = fixture(async data => {
    calls.push(data);
    if (calls.length === 1) { const error = Error('Sharing target rejected the PDF'); error.name = 'NotAllowedError'; throw error; }
  });
  const file = { name: 'learner.pdf' };
  f.ctx.showPreparedReport('blob:report', 'learner.pdf', false, {
    file, shareData: { files: [file], title: 'Report', text: 'Message' },
    channel: 'whatsapp', recipient: '233243443688', subject: 'Report', text: 'Report attached',
    onResult: state => f.results.push(state)
  });
  await f.nodes.get('[data-report-share]').click();
  assert.equal(f.nodes.get('[data-report-share]').textContent, 'Try PDF only');
  assert.match(f.nodes.get('[data-report-compose]').href, /^https:\/\/wa\.me\/233243443688\?/);
  assert.match(f.nodes.get('[data-report-note]').textContent, /Save PDF/);
  assert.match(f.nodes.get('[data-report-error]').textContent, /NotAllowedError/);
  assert.equal(f.downloaded, false);
  assert.deepEqual(f.results, ['fallback']);
  await f.nodes.get('[data-report-share]').click();
  assert.deepEqual(Object.keys(calls[1]), ['files']);
  assert.deepEqual(f.results, ['fallback', 'shared']);
  assert.equal(f.overlay.removed, true);
});

test('unsupported file sharing opens a parent email draft and waits for an explicit PDF save', () => {
  const f = fixture(async () => {});
  f.ctx.showPreparedReport('blob:report', 'learner.pdf', false, {
    fallback: true, channel: 'email', recipient: 'parent@example.com', subject: 'Report card', text: 'Report attached'
  });
  assert.equal(f.nodes.get('[data-report-share]').hidden, true);
  assert.match(f.nodes.get('[data-report-compose]').href, /^mailto:parent%40example\.com\?subject=Report%20card/);
  assert.equal(f.nodes.get('[data-report-compose]').hidden, false);
  assert.equal(f.downloaded, false);
});

test('Head Teacher reviews the exact PDF, grade scale and parent recipient before publishing', async () => {
  const f = fixture(async () => {});
  const pdfBlob = { arrayBuffer: async () => new ArrayBuffer(0) };
  f.ctx.showPreparedReport('blob:report', 'learner.pdf', false, null, {
    schoolId: 'school-1', classId: 'class-1', studentId: 'student-1', studentName: 'Learner',
    term: 'Term 1', year: '2026/2027', parentEmail: 'parent@example.com',
    earlyYears: true, classWeight: 50, pdfBlob
  });
  assert.equal(f.renderedBlob, pdfBlob);
  assert.equal(f.nodes.get('[data-report-open]').href, 'blob:report');
  assert.doesNotMatch(f.overlay.innerHTML, /<iframe data-report-pdf/);
  assert.match(f.nodes.get('[data-report-scale]').textContent, /Nursery\/KG/);
  assert.match(f.nodes.get('[data-report-scale-bands]').textContent, /Excellent/);
  assert.equal(f.nodes.get('[data-report-recipient]').textContent, 'parent@example.com');
  assert.equal(f.nodes.get('[data-report-publish]').disabled, true);
  assert.equal(f.nodes.get('[data-report-share]').disabled, true);
  f.nodes.get('[data-report-reviewed]').checked = true;
  f.nodes.get('[data-report-reviewed]').change();
  assert.equal(f.nodes.get('[data-report-publish]').disabled, false);
  assert.equal(f.nodes.get('[data-report-share]').disabled, false);
});

test('a browser without a built-in PDF viewer offers the original file for download', () => {
  const f = fixture(async () => {});
  f.ctx.navigator.pdfViewerEnabled = false;
  f.ctx.showPreparedReport('blob:original-report', 'learner_term1.pdf', false);
  const open = f.nodes.get('[data-report-open]');
  assert.equal(open.hidden, false);
  assert.equal(open.href, 'blob:original-report');
  assert.equal(open.download, 'learner_term1.pdf');
  assert.match(f.nodes.get('[data-report-error]').textContent, /does not have an embedded PDF viewer/);
});
