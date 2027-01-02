'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const jspdf = require('../vendor/cdn/jspdf/2.5.1/jspdf.umd.min.js');
const form = require('../admissions-form-pdf.js');

const branding = { available: true, schoolName: 'Synthetic School Academy',
  address: '1 Sample Road', phone: '0241234567', email: 'office@example.test',
  privacyVersion: 'Admissions 2026', privacyNotice: 'Synthetic School uses these details to review admission applications. Unsuccessful applications are removed after the decision is sent.',
  logoDataUrl: 'data:image/png;base64,' + fs.readFileSync('icon-192.png').toString('base64') };
const classes = [{ name: 'Basic One', optionCode: 'private-option-code' }, { name: 'JHS 1', optionCode: 'another-private-code' }];
const load = async bytes => {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs.getDocument({ data: new Uint8Array(bytes) }).promise;
};

test('blank PDF downloads follow the online submission form without submitting it', () => {
  const html = fs.readFileSync('admissions.html', 'utf8');
  const formStart = html.indexOf('<form id="applicationForm"');
  const submit = html.indexOf('id="submitApplication"');
  const downloads = html.indexOf('id="admissionFormDownloads"');
  const formEnd = html.indexOf('</form>', formStart);
  assert(formStart >= 0 && submit > formStart && downloads > submit && downloads < formEnd);
  for (const id of ['downloadFillableForm', 'downloadPrintableForm']) {
    assert.match(html, new RegExp('id="' + id + '" type="button"'));
  }
  assert.equal(html, fs.readFileSync('public/admissions.html', 'utf8'));
});

test('fillable form is A4, school branded and has editable agreed fields', async () => {
  const result = form.generate(jspdf, branding, classes, '2026/2027', true);
  assert.equal(result.logoIncluded, true);
  assert.equal(result.filename, 'SchoolHub-admissions-2026-2027-fillable-v1-2.pdf');
  const bytes = Buffer.from(result.pdf.output('arraybuffer'));
  const pdf = await load(bytes), fields = await pdf.getFieldObjects();
  assert.equal(pdf.numPages, 3);
  assert.equal(fields.size, 27);
  assert.equal(fields.get('child_full_name')[0].type, 'text');
  assert.equal(fields.get('child_full_name')[0].value, '');
  assert.equal(fields.has('child_date_of_birth'), false);
  for (const name of ['child_birth', 'declaration_date']) {
    assert.equal(fields.get(name + '_year')[0].type, 'combobox');
    assert.equal(fields.get(name + '_month')[0].type, 'combobox');
    assert.equal(fields.get(name + '_day')[0].type, 'combobox');
    const choices = part => fields.get(name + '_' + part)[0].items.map(item => item.displayValue);
    assert(choices('month').includes('05') && choices('month').includes('12'));
    assert(choices('day').includes('14'));
    assert(!choices('day').includes('34'));
    assert(!choices('month').includes('13'));
  }
  assert(fields.get('child_birth_year')[0].items.some(item => item.displayValue === '2015'));
  const dayWidget = (await (await pdf.getPage(1)).getAnnotations())
    .find(item => item.fieldName === 'child_birth_day');
  assert.equal(dayWidget.isEditable, false);
  assert.equal(fields.get('guardian_declaration')[0].value, 'Off');
  assert.deepEqual(fields.get('class_applied_for')[0].items.map(item => item.displayValue), ['', 'Basic One', 'JHS 1']);
  assert.deepEqual(fields.get('disability_category')[0].items.map(item => item.displayValue).slice(1), form.disability);
  const page = await pdf.getPage(1), items = (await page.getTextContent()).items;
  const text = items.map(item => item.str).join(' ');
  assert(Math.abs(page.view[2] - 595.28) < 0.1 && Math.abs(page.view[3] - 841.89) < 0.1);
  assert(text.includes(branding.schoolName));
  assert(text.includes(branding.address));
  for (const value of [branding.schoolName, `Address: ${branding.address}`, `Phone: ${branding.phone}`,
    'Blank application for admission']) {
    const item = items.find(part => part.str.includes(value));
    assert(item, `Missing centered header text: ${value}`);
    assert(Math.abs(item.transform[4] + item.width / 2 - page.view[2] / 2) < 1,
      `Header text is not centered: ${value}`);
  }
  assert(!text.includes('private-option-code'));
  assert(!text.includes('Application reference: SH-'));
  const notice = (await (await pdf.getPage(3)).getTextContent()).items.map(item => item.str).join(' ');
  assert(notice.includes('School admissions privacy notice'));
  assert(notice.includes('Synthetic School uses these details'));
  await pdf.cleanup();
});

test('PDF.js can save entered values and reopen them in the same PDF', async () => {
  const result = form.generate(jspdf, branding, classes, '2026/2027', true);
  const pdf = await load(Buffer.from(result.pdf.output('arraybuffer')));
  const fields = await pdf.getFieldObjects();
  for (const [name, value] of [['child_full_name', 'Synthetic Child'],
    ['class_applied_for', 'Basic One'], ['guardian_full_name', 'Synthetic Guardian'],
    ['child_birth_year', '2015'], ['child_birth_month', '05'], ['child_birth_day', '14'],
    ['declaration_date_year', '2026'], ['declaration_date_month', '12'], ['declaration_date_day', '14']]) {
    pdf.annotationStorage.setValue(fields.get(name)[0].id, { value });
  }
  const saved = await pdf.saveDocument();
  await pdf.cleanup();
  const reopened = await load(saved), filled = await reopened.getFieldObjects();
  assert.equal(filled.get('child_full_name')[0].value, 'Synthetic Child');
  assert.equal(filled.get('class_applied_for')[0].value, 'Basic One');
  assert.equal(filled.get('guardian_full_name')[0].value, 'Synthetic Guardian');
  assert.equal(filled.get('child_birth_year')[0].value, '2015');
  assert.equal(filled.get('child_birth_month')[0].value, '05');
  assert.equal(filled.get('child_birth_day')[0].value, '14');
  await reopened.cleanup();
});

test('printable form has the same A4 school identity but no editable widgets', async () => {
  const result = form.generate(jspdf, branding, classes, '2026/2027', false);
  assert.equal(result.filename, 'SchoolHub-admissions-2026-2027-printable-v1-2.pdf');
  const pdf = await load(Buffer.from(result.pdf.output('arraybuffer')));
  assert.equal(pdf.numPages, 3);
  assert.equal(await pdf.getFieldObjects(), null);
  assert.equal((await (await pdf.getPage(1)).getAnnotations()).length, 0);
  const page2 = (await (await pdf.getPage(2)).getTextContent()).items.map(item => item.str).join(' ');
  assert(page2.includes('School use only'));
  assert(page2.includes('return it'));
  await pdf.cleanup();
});

test('a long school notice continues onto another PDF page without truncation', async () => {
  const end = 'End of the school admissions privacy notice.';
  const longBranding = { ...branding, privacyNotice: 'School notice for parents.\n'.repeat(75) + end };
  const result = form.generate(jspdf, longBranding, classes, '2026/2027', false);
  const pdf = await load(Buffer.from(result.pdf.output('arraybuffer')));
  assert(pdf.numPages > 3);
  const last = (await (await pdf.getPage(pdf.numPages)).getTextContent()).items.map(item => item.str).join(' ');
  assert(last.includes(end));
  await pdf.cleanup();
});

test('long school contact details remain available on the notice page', async () => {
  const detailed = { ...branding,
    address: 'Long school address '.repeat(16) + 'END-OF-ADDRESS',
    email: 'long-contact-' + 'x'.repeat(110) + '@example.test' };
  const result = form.generate(jspdf, detailed, classes, '2026/2027', false);
  const pdf = await load(Buffer.from(result.pdf.output('arraybuffer')));
  let appendix = '';
  for (let number = 3; number <= pdf.numPages; number++) {
    appendix += (await (await pdf.getPage(number)).getTextContent()).items.map(item => item.str).join(' ');
  }
  assert(appendix.includes('School contact details'));
  assert(appendix.includes('END-OF-ADDRESS'));
  assert(appendix.includes('@example.test'));
  await pdf.cleanup();
});
