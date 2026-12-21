'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('app-4.js', 'utf8');
const bands = app.slice(app.indexOf('const GRADE_BANDS ='), app.indexOf('function gradeKey('));
const scaling = app.slice(app.indexOf('function gradingWeights('), app.indexOf('function ordinal('));
const results = app.slice(app.indexOf('function computeAggregate('), app.indexOf('/* ---------- Report Card Themes'));
const reportPage = app.slice(app.indexOf('function drawReportPage('), app.indexOf('async function storageRefToDataUrl('));
const parentPortal = fs.readFileSync('parent-portal.js', 'utf8');
const parentScale = parentPortal.slice(parentPortal.indexOf('function schoolGradeAndRemark('), parentPortal.indexOf('function renderParentData('));

test('each school uses its selected weights, grades, remarks and keeps older terms stable', () => {
  for (const [preset, expected, grade, remark] of [['50-50', 65, 4, 'Proficient'], ['30-70', 71, 2, 'Higher']]) {
    const settings = { currentTerm: 'Term 2', currentYear: '2026/2027', reportLayout: 'standard',
      gradingWeightPreset: preset, gradingWeightsByTerm: { 'Term 1__2026/2027': '50-50' } };
    const subjects = [{ id: 'math', name: 'Mathematics' }];
    const context = {
      DB: { get: key => key === 'settings' ? settings : { 'class__Term 2__2026/2027': { pupil: { math: { c: 30, e: 80 } } },
        'class__Term 1__2026/2027': { pupil: { math: { c: 30, e: 80 } } } } },
      KEYS: { settings: 'settings', grades: 'grades' },
      studentsForClassYear: () => [{ id: 'pupil' }],
      reportSubjectsForClass: () => subjects,
      classSubjectSet: () => ({ level: 'primary', ids: ['math'] }),
      gradeKey: (classId, term, year) => `${classId}__${term}__${year}`
    };
    vm.createContext(context);
    vm.runInContext(bands + scaling + app.slice(app.indexOf('function hasReportScore('),app.indexOf('function reportReadinessFor(')) + results, context);
    const current = context.computeClassResults('class', 'Term 2', '2026/2027')[0];
    const past = context.computeClassResults('class', 'Term 1', '2026/2027')[0];
    assert.equal(current.entries[0].total, expected);
    assert.equal(current.entries[0].grade, grade);
    assert.equal(current.entries[0].remark, remark);
    assert.equal(current.overallRemark, remark);
    assert.equal(past.entries[0].total, 65);
    assert.equal(past.entries[0].grade, 4);
    assert.equal(past.entries[0].remark, 'Proficient');
    assert.equal(context.computeSubjectPositions('class', 'Term 2', '2026/2027').math.pupil.position, 1);
  }
});

test('WAEC-style school scale applies every supplied boundary and keeps GES proficiency remarks', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(bands, context);
  const cases = [
    [80, 1, 'Highest'], [79, 2, 'Higher'], [70, 2, 'Higher'],
    [69, 3, 'High'], [65, 3, 'High'], [64, 4, 'High Average'],
    [60, 4, 'High Average'], [59, 5, 'Average'], [55, 5, 'Average'],
    [54, 6, 'Low Average'], [50, 6, 'Low Average'], [49, 7, 'Low'],
    [45, 7, 'Low'], [44, 8, 'Lower'], [40, 8, 'Lower'],
    [39, 9, 'Lowest'], [0, 9, 'Lowest']
  ];
  for (const [score, grade, remark] of cases) {
    assert.equal(context.getGradeFor(score, '30-70'), grade);
    assert.equal(context.getRemarkFor(score, '30-70'), remark);
  }
  assert.equal(context.getGradeFor(75, '50-50'), 2);
  assert.equal(context.getRemarkFor(75, '50-50'), 'Proficient');
});

test('Parent Portal grades and remarks match the school report for both schemes', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(bands + parentScale, context);
  for (const score of Array.from({ length: 101 }, (_, index) => index)) {
    for (const [scheme, weight] of [['50-50', 50], ['30-70', 30]]) {
      const parent = context.schoolGradeAndRemark(score, weight);
      assert.equal(parent.grade, context.getGradeFor(score, scheme));
      assert.equal(parent.remark, context.getRemarkFor(score, scheme));
    }
  }
});

test('Nursery/KG uses the school-defined A–E scale in results and Parent Portal', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(bands + parentScale, context);
  for (const [score, grade, remark] of [
    [100, 'A', 'Excellent'], [80, 'A', 'Excellent'], [79, 'B', 'Very Good'],
    [70, 'B', 'Very Good'], [69, 'C', 'Good'], [60, 'C', 'Good'],
    [59, 'D', 'Pass'], [50, 'D', 'Pass'], [49, 'E', 'Needs Improvement'],
    [0, 'E', 'Needs Improvement']
  ]) {
    assert.equal(context.getGradeFor(score, 'early-years'), grade);
    assert.equal(context.getRemarkFor(score, 'early-years'), remark);
    assert.equal(context.schoolGradeAndRemark(score, 50, 'early-years').grade, grade);
    assert.equal(context.schoolGradeAndRemark(score, 30, 'early-years').remark, remark);
  }
});

test('schools without a saved choice retain 50/50 and simple reports remain exam only', () => {
  const context = {};
  vm.createContext(context);
  vm.runInContext(scaling, context);
  assert.equal(context.gradingWeights({}, 'Term 1', '2026/2027').class, 50);
  assert.equal(context.scaleClass(60, 30) + context.scaleExam(100, 70), 100);
  assert.equal(context.scaleClass(30, 30) + context.scaleExam(80, 70), 71);
});

test('printed WAEC-style report shows all nine school bands while GES keeps its current legend', () => {
  const theme = { primary: [20, 80, 70], dark: [10, 50, 40], text: [20, 30, 25],
    accent: [180, 130, 30], paper: [255, 255, 255], light: [245, 245, 245],
    pale: [235, 240, 235], muted: [90, 90, 90], red: [150, 30, 30],
    white: [255, 255, 255], rule: [210, 210, 210],
    headerH: 39, headerRadius: 3, cardH: 31, cardRadius: 2, footerH: 9,
    footerAccent: 1, infoH: 36, signatureH: 21, legendH: 18 };
  const settings = { schoolName: 'Test School', currentTerm: 'Term 1', currentYear: '2026/2027',
    reportLayout: 'standard', gradingWeightPreset: '30-70' };
  const context = { getReportTheme: () => theme, calculateTimesOpen: () => 0,
    reportPupilAttendance: () => 0, getStaffSignatures: () => ({}),
    reportCompletenessNotes: () => [], ordinal: n => String(n) };
  vm.createContext(context);
  vm.runInContext(bands + scaling + reportPage, context);
  const printed = [];
  const doc = new Proxy({
    internal: { pageSize: { getWidth: () => 210, getHeight: () => 297 } },
    text: (value, x, y) => { printed.push({ value: String(value), x, y }); },
    splitTextToSize: value => [String(value)]
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  const result = { student: { id: 'pupil', name: 'Example Pupil' }, entries: [], totalSum: 0, aggregate: null };
  context.drawReportPage(doc, result, settings, {}, 1, { name: 'JHS 3' }, {}, {});
  const text = printed.map(item => item.value);
  assert.ok(text.includes('WAEC-STYLE SCHOOL SCALE - NOT OFFICIAL WAEC GRADE BOUNDARIES'));
  for (const [grade, range, remark] of [
    [1, '80-100', 'Highest'], [2, '70-79', 'Higher'], [3, '65-69', 'High'],
    [4, '60-64', 'High Average'], [5, '55-59', 'Average'], [6, '50-54', 'Low Average'],
    [7, '45-49', 'Low'], [8, '40-44', 'Lower'], [9, '0-39', 'Lowest']
  ]) assert.ok(text.includes(`${grade}   ${range}   ${remark}`));
  assert.ok(printed.filter(item => /^\d   \d+-\d+/.test(item.value)).every(item => item.x >= 12 && item.x < 198 && item.y < 297));
  printed.length = 0;
  settings.gradingWeightPreset = '50-50';
  context.drawReportPage(doc, result, settings, {}, 1, { name: 'JHS 3' }, {}, {});
  assert.ok(printed.some(item => item.value === 'GRADING SCALE'));
  assert.ok(printed.some(item => item.value === 'REMARKS GUIDE'));
  assert.ok(!printed.some(item => item.value.startsWith('WAEC-STYLE')));
});

test('Nursery/KG observations appear on the printed report beside numeric results', () => {
  const theme = { primary: [20, 80, 70], dark: [10, 50, 40], text: [20, 30, 25],
    accent: [180, 130, 30], paper: [255, 255, 255], light: [245, 245, 245],
    pale: [235, 240, 235], muted: [90, 90, 90], red: [150, 30, 30],
    white: [255, 255, 255], rule: [210, 210, 210],
    headerH: 39, headerRadius: 3, cardH: 31, cardRadius: 2, footerH: 9,
    footerAccent: 1, infoH: 36, signatureH: 21, legendH: 18 };
  const context = { getReportTheme: () => theme, calculateTimesOpen: () => 0,
    reportPupilAttendance: () => 0, getStaffSignatures: () => ({}),
    reportCompletenessNotes: () => [], ordinal: n => String(n) };
  vm.createContext(context);
  vm.runInContext(bands + scaling + reportPage, context);
  const printed = [];
  const doc = new Proxy({
    internal: { pageSize: { getWidth: () => 210, getHeight: () => 297 } },
    text: value => printed.push(String(value)),
    splitTextToSize: value => [String(value)]
  }, { get: (target, key) => key in target ? target[key] : () => {} });
  context.drawReportPage(doc,
    { student: { id: 'pupil', name: 'Example Pupil' }, entries: [], totalSum: 0, aggregate: null, earlyYears: true },
    { schoolName: 'Test School', currentTerm: 'Term 1', currentYear: '2026/2027', reportLayout: 'standard' },
    {}, 1, { name: 'KG One' },
    { observations: { communication: 'Explains ideas during story time.', participation: 'Joins group activities.', independence: 'Organises belongings.' } }, {});
  assert.ok(printed.includes('NURSERY / KG OBSERVATIONS'));
  assert.ok(printed.includes('Communication: Explains ideas during story time.'));
  assert.ok(printed.includes('Participation: Joins group activities.'));
  assert.ok(printed.includes('Independence: Organises belongings.'));
});
