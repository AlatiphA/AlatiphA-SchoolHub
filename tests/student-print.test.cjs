const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const printSource = source.slice(source.indexOf('function printDetailsTable('), source.indexOf('/* Replace Staff screen-print behavior'));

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
    STUDENT_TRANSFER_FIELDS: [{ key: 'name', label: 'Full Name' }, { key: 'admissionId', label: 'Student ID' }, { key: 'classId', label: 'Class' }],
    studentTransferValue: (student, key) => student[key], calculateStudentAge: () => '',
    escapeHtml: value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    alert: message => alerts.push(message)
  };
  vm.createContext(context);
  vm.runInContext(printSource, context);
  context.printStudentsDetailsTable();
  assert.equal(alerts.length, 0);
  assert.equal(frames.length, 1);
  const html = frames[0].srcdoc;
  assert.equal((html.match(/<table>/g) || []).length, 1);
  assert.equal((html.match(/<tr>/g) || []).length, size + 1);
  assert.match(html, new RegExp(`All current learners in KG One`));
  assert.match(html, new RegExp(`Learner ${size}`));
  assert.doesNotMatch(html, /Other class learner/);
  assert.match(html, /thead\{display:table-header-group\}/);
});
