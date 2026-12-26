const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const printSource = source.slice(source.indexOf('function printTableDocument('), source.indexOf('/* Replace Staff screen-print behavior'));

for (const size of [2, 70]) test(`student print includes all ${size} current learners in one continuous table`, () => {
  const frames = [], alerts = [];
  const students = Array.from({ length: size }, (_, index) => ({ id: `p${index}`, classId: 'a', name: `Learner ${index + 1}`, admissionId: `${index + 1}` }));
  students.push({ id: 'other', classId: 'b', name: 'Other class learner', admissionId: 'B' });
  const context = {
    document: {
      getElementById: id => id === 'studentClassSelect' ? { value: 'a' } : null,
      createElement: () => ({ style: {} }),
      body: { appendChild: frame => frames.push(frame) }
    },
    DB: { get: () => ({ schoolName: 'Test School' }) }, KEYS: { settings: 'settings' },
    getAccessibleClasses: () => [{ id: 'a', name: 'KG One' }, { id: 'b', name: 'KG Two' }],
    getAccessibleStudents: () => students,
    currentStudentTableRows: () => students.filter(student => student.classId === 'a'),
    STUDENT_DETAILS_COLUMNS: [{ key: 'name', label: 'Full Name' }, { key: 'admissionId', label: 'Student ID' }, { key: 'classId', label: 'Class' }],
    studentDetailsValue: (student, key) => student[key],
    escapeHtml: value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    alert: message => alerts.push(message),
    setTimeout: () => 1, clearTimeout: () => {}
  };
  vm.createContext(context);
  vm.runInContext(printSource, context);
  context.printStudentsDetailsTable();
  assert.equal(alerts.length, 0);
  assert.equal(frames.length, 1);
  const html = frames[0].srcdoc;
  assert.equal((html.match(/<table\b/g) || []).length, 1);
  assert.equal((html.match(/<tr>/g) || []).length, size + 1);
  assert.match(html, new RegExp(`All matching learners in KG One`));
  assert.match(html, new RegExp(`Learner ${size}`));
  assert.doesNotMatch(html, /Other class learner/);
  assert.match(html, /class="broadsheet-heading"/);
  assert.match(html, /\.broadsheet-heading\{text-align:center/);
  assert.match(html, /\.student-print-table thead th\{[^}]*text-align:center/);
  assert.match(html, /<colgroup><col style="width:/);
  assert.match(html, /thead\{display:table-header-group\}/);
  assert.match(html, /@page\{size:A4 landscape;margin:8mm\}/);
  assert.doesNotMatch(html, /1200px|broadsheet-scroll|table-view-student/);
});

test('student print respects the complete filtered set and cleans up after print', () => {
  const frames = [], alerts = [], listeners = {};
  const students = Array.from({length: 80}, (_, index) => ({name: `Learner ${index + 1}`, classId: 'a'}));
  const context = {
    document: {
      getElementById: id => ({studentClassSelect: {value: 'a'}, studentSearchInput: {value: 'Learner 7'}}[id] || null),
      createElement: () => ({style: {}, remove() {this.removed = true;}, contentWindow: {addEventListener(type, handler) {listeners[type] = handler;}, focus() {}, print() {}}}),
      body: {appendChild: frame => frames.push(frame)}
    },
    DB: {get: () => ({schoolName: 'School'})}, KEYS: {settings: 'settings'},
    getAccessibleClasses: () => [{id: 'a', name: 'Class A'}],
    currentStudentTableRows: () => students.filter(student => student.name.includes('7')),
    STUDENT_DETAILS_COLUMNS: [{key: 'name', label: 'Full Name'}, {key: 'classId', label: 'Class'}],
    studentDetailsValue: (student, key) => student[key],
    escapeHtml: value => String(value), alert: message => alerts.push(message),
    setTimeout: () => 1, clearTimeout: () => {}
  };
  vm.createContext(context); vm.runInContext(printSource, context); context.printStudentsDetailsTable();
  const html = frames[0].srcdoc;
  assert.match(html, /Learner 7/);
  assert.match(html, /Learner 70/);
  assert.doesNotMatch(html, /Learner 80/);
  assert.match(html, /Search: Learner 7/);
  frames[0].onload(); listeners.afterprint();
  assert.equal(frames[0].removed, true);
  assert.equal(alerts.length, 0);
});
