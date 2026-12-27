const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync('app-4.js', 'utf8');
const source = app.slice(app.indexOf('async function showStudentDetails('), app.indexOf('function closeStudentDetails('));

function fixture(head = true) {
  const student = { id: 'p1', name: 'Learner One', classId: 'kg', parentEmail: '' };
  const content = { innerHTML: '', querySelector: () => null };
  const dialog = { classList: { remove() {} } };
  const context = {
    KEYS: { students: 'students', classes: 'classes', settings: 'settings', grades: 'grades', remarks: 'remarks' },
    DB: { get(key) { return key === 'students' ? [student] : key === 'classes' ? [{ id: 'kg', name: 'KG One' }] : key === 'settings' ? { currentTerm: 'Term 1', currentYear: '2026/2027' } : []; } },
    document: { getElementById(id) { return id === 'studentDetailsContent' ? content : dialog; } },
    isTeacher: () => !head, isHeadTeacher: () => head, canAccessClass: () => true,
    canPrintClassReports: () => head, calculateStudentAge: () => '',
    gradeKey: () => 'kg__Term 1__2026/2027',
    dirtyIdsFor: key => key === 'grades' ? ['kg__Term 1__2026/2027'] : [],
    syncErrors: new Map(),
    computeClassResults: () => [{ student, entries: [{ subject: { id: 'literacy' } }, { subject: { id: 'numeracy' } }], subjectCount: 4 }],
    reportSubjectsForClass: () => [
      { id: 'literacy', name: 'Literacy' }, { id: 'numeracy', name: 'Numeracy' },
      { id: 'art', name: 'Creative Arts' }, { id: 'world', name: 'Our World, Our People' }
    ],
    escapeHtml: value => String(value), isDataImage: () => false,
    getOrSyncReportImage: async () => '', currentSchoolId: 'school', console
  };
  vm.createContext(context);
  const disabilityHelpers = fs.readFileSync('app-4.js','utf8'); vm.runInContext(disabilityHelpers.slice(disabilityHelpers.indexOf('const DISABILITY_CATEGORIES'), disabilityHelpers.indexOf('const STUDENT_DETAILS_COLUMNS')), context); vm.runInContext(source, context);
  return { context, content };
}

test('learner details show missing KG subjects and class-result sync without claiming delivery', async () => {
  const { context, content } = fixture();
  await context.showStudentDetails('p1');
  assert.match(content.innerHTML, /2 of 4 subject results complete/);
  assert.match(content.innerHTML, /Creative Arts, Our World, Our People/);
  assert.match(content.innerHTML, /waiting for cloud confirmation/);
  assert.match(content.innerHTML, /Add a Parent\/Guardian Email/);
  assert.match(content.innerHTML, /data-student-report/);
  assert.match(content.innerHTML, /data-student-portal/);
});

test('subject teachers see their grade route without head-teacher report and parent actions', async () => {
  const { context, content } = fixture(false);
  await context.showStudentDetails('p1');
  assert.match(content.innerHTML, /data-student-grades/);
  assert.doesNotMatch(content.innerHTML, /data-student-report|data-student-portal|data-student-communication/);
});
