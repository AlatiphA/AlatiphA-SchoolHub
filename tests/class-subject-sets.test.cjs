'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('app-4.js', 'utf8');
const helpers = app.slice(app.indexOf('const EARLY_YEARS_SUBJECTS ='), app.indexOf('function canAccessClass('));
const reportHelper = app.slice(app.indexOf('function reportSubjectsForClass('), app.indexOf('function confirmParentReportCompleteness('));
const resultsCode = app.slice(app.indexOf('function computeAggregate('), app.indexOf('// Per-subject class-wide position:'));

function fixture() {
  const subjects = [
    { id: 'english', name: 'English Language', order: 0 },
    { id: 'math', name: 'Mathematics', order: 1 },
    { id: 'science', name: 'Science', order: 2 },
    { id: 'history', name: 'History', order: 3 },
    { id: 'rme', name: 'RME', order: 4 },
    { id: 'art', name: 'Creative Arts', order: 5 },
    { id: 'literacy', name: 'Literacy', order: 6, earlyYearsOnly: true },
    { id: 'numeracy', name: 'Numeracy', order: 7, earlyYearsOnly: true },
    { id: 'world', name: 'Our World, Our People', order: 8, earlyYearsOnly: true }
  ];
  const period = encodeURIComponent('Term 1__2026/2027');
  const classes = [
    { id: 'kg', level: 'early-years', subjectIds: ['literacy', 'numeracy', 'art', 'world'], subjectSets: { [period]: { level: 'early-years', ids: ['literacy', 'numeracy', 'art', 'world'] } } },
    { id: 'jhs', level: 'jhs', subjectIds: ['english', 'math', 'science', 'history', 'rme', 'art'], subjectSets: { [period]: { level: 'jhs', ids: ['english', 'math', 'science', 'history', 'rme', 'art'] } } },
    { id: 'primary' }
  ];
  const pupils = [{ id: 'one' }, { id: 'two' }];
  const grades = {
    kg: { one: Object.fromEntries(['literacy', 'numeracy', 'art', 'world'].map(id => [id, { e: 80 }])), two: Object.fromEntries(['literacy', 'numeracy', 'art'].map(id => [id, { e: 70 }])) },
    jhs: { one: Object.fromEntries(['english', 'math', 'science', 'history', 'rme', 'art'].map(id => [id, { e: 80 }])) }
  };
  const context = {
    KEYS: { classes: 'classes', subjects: 'subjects', settings: 'settings', grades: 'grades' },
    DB: { get: key => key === 'classes' ? classes : key === 'subjects' ? subjects : key === 'settings' ? { currentTerm: 'Term 1', currentYear: '2026/2027', reportLayout: 'simple' } : grades },
    sortSubjectsByOrder: list => list.slice().sort((a, b) => a.order - b.order),
    getAccessibleSubjects: () => subjects,
    canPrintClassReports: () => true,
    studentsForClassYear: () => pupils,
    gradeKey: classId => classId,
    getGradeFor: (_total, scheme) => scheme === 'early-years' ? 'B' : 2,
    getRemarkFor: () => 'Good',
    gradingWeights: () => ({ class: 50, exam: 50 })
  };
  vm.createContext(context);
  vm.runInContext(helpers + reportHelper + resultsCode, context);
  return { context, classes, subjects };
}

test('nursery/KG, JHS and legacy primary classes use different subject lists', () => {
  const { context } = fixture();
  assert.deepEqual(Array.from(context.reportSubjectsForClass('kg'), s => s.name), ['Literacy', 'Numeracy', 'Creative Arts', 'Our World, Our People']);
  assert.deepEqual(Array.from(context.reportSubjectsForClass('jhs'), s => s.id), ['english', 'math', 'science', 'history', 'rme', 'art']);
  assert.deepEqual(Array.from(context.reportSubjectsForClass('primary'), s => s.id), ['english', 'math', 'science', 'history', 'rme', 'art']);
});

test('four complete nursery/KG results rank; three are clearly incomplete', () => {
  const { context } = fixture();
  const [complete, missing] = context.computeClassResults('kg', 'Term 1', '2026/2027');
  assert.equal(complete.subjectCount, 4);
  assert.equal(complete.entries.length, 4);
  assert.equal(complete.aggregate, 8);
  assert.equal(complete.position, 1);
  assert.equal(missing.subjectCount, 4);
  assert.equal(missing.entries.length, 3);
  assert.equal(missing.aggregate, null);
  assert.equal(missing.position, null);
  const jhs = context.computeClassResults('jhs', 'Term 1', '2026/2027')[0];
  assert.equal(jhs.subjectCount, 6);
  assert.equal(jhs.aggregate, 12);
});

test('nursery/KG readiness follows the class selection when a subject is removed or added', () => {
  const { context, classes, subjects } = fixture();
  const kg = classes.find(item => item.id === 'kg');
  const period = encodeURIComponent('Term 1__2026/2027');
  kg.subjectSets[period].ids = ['literacy', 'numeracy', 'art'];
  let [complete, missing] = context.computeClassResults('kg', 'Term 1', '2026/2027');
  assert.equal(complete.subjectCount, 3);
  assert.equal(complete.aggregate, 6);
  assert.equal(missing.aggregate, 6);
  subjects.push({ id: 'play', name: 'Play', order: 9 });
  kg.subjectSets[period].ids.push('play');
  [complete, missing] = context.computeClassResults('kg', 'Term 1', '2026/2027');
  assert.equal(complete.subjectCount, 4);
  assert.equal(complete.aggregate, null);
  assert.equal(missing.aggregate, null);
});

test('a later subject edit does not change a saved earlier term', () => {
  const { context, classes } = fixture();
  const jhs = classes.find(item => item.id === 'jhs');
  jhs.subjectSets[encodeURIComponent('Term 3__2025/2026')] = { level: 'jhs', ids: ['english', 'math'] };
  jhs.subjectIds = ['science', 'history', 'rme', 'art'];
  assert.deepEqual(Array.from(context.reportSubjectsForClass('jhs', 'Term 3', '2025/2026'), s => s.id), ['english', 'math']);
  assert.deepEqual(Array.from(context.reportSubjectsForClass('jhs', 'Term 1', '2026/2027'), s => s.id), ['english', 'math', 'science', 'history', 'rme', 'art']);
});
