const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('report-theme-preview.js', 'utf8');

async function previewWith(photo) {
  const drawn = [];
  const reportBlob = { type: 'application/pdf' };
  const events = {};
  const close = { addEventListener(name, listener) { events[name] = listener; }, focus() {} };
  const apply = { addEventListener() {} };
  const host = {};
  const overlay = {
    querySelector(selector) { return selector === '[data-theme-image]' ? host : selector === '[data-theme-apply-preview]' ? apply : close; },
    querySelectorAll() { return [close]; },
    addEventListener() {}, setAttribute() {}, remove() {}
  };
  const settings = { currentTerm: 'Term 1', currentYear: '2026/2027' };
  const result = { student: { id: 'learner-1', name: 'Learner' } };
  const ctx = {
    window: { SchoolHubPdfPreview: { mount(blob) { assert.equal(blob, reportBlob); return { destroy() {} }; } } },
    document: {
      baseURI: 'https://example.org/SchoolHub/', activeElement: { focus() {} },
      getElementById(id) { return id === 'reportsClassSelect' ? { value: 'class-1' } : null; },
      createElement() { return overlay; }, body: { appendChild() {} }
    },
    URL, Uint8Array, String, Promise,
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    fetch: async () => ({ ok: true, arrayBuffer: async () => Uint8Array.of(0xff, 0xd8, 0xff).buffer }),
    enforceGuestTrial: () => true, isActiveGuest: () => false,
    REPORT_THEMES: { bw: { title: 'Classic' } },
    DB: { get(key) { return key === 'settings' ? settings : key === 'classes' ? [{ id: 'class-1' }] : {}; } },
    KEYS: { settings: 'settings', classes: 'classes', remarks: 'remarks' },
    canPrintClassReports: () => true, computeClassResults: () => [result],
    escapeHtml: value => String(value),
    loadReportFeeBalances: async () => ({}), prepareReportAssets: async () => ({ photo }),
    gradeKey: () => 'grade', reportFeeRemarks: () => ({}),
    reportPdfConstructor: () => class { getNumberOfPages() { return 1; } setPage() {} output() { return reportBlob; } },
    drawReportPage(...args) { drawn.push(args[7]); },
    computeSubjectPositions: () => ({}), drawReportPreviewWatermark() {},
    console: { warn() {} }
  };
  vm.createContext(ctx);
  vm.runInContext(source, ctx);
  await ctx.window.SchoolHubThemePreview.open('bw');
  return drawn[0];
}

test('theme previews use the supplied no-image artwork only when the learner has no photo', async () => {
  const missing = await previewWith('');
  assert.match(missing.photo, /^data:image\/jpeg;base64,/);
  const real = await previewWith('data:image/png;base64,REALPHOTO');
  assert.equal(real.photo, 'data:image/png;base64,REALPHOTO');
});

test('the preview placeholder is confined to theme previews, not report generation', () => {
  const reports = fs.readFileSync('app-4.js', 'utf8');
  assert.doesNotMatch(reports, /preview-no-image\.jpg/);
  assert.match(reports, /drawReportPage\(doc, result, settings, positions, numOnRoll, classInfo, studentRemarks, assets\)/);
});
