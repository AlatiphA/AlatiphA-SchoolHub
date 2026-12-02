'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync('app-4.js', 'utf8');
const scaling = app.slice(app.indexOf('function gradingWeights('), app.indexOf('function ordinal('));
const results = app.slice(app.indexOf('function computeAggregate('), app.indexOf('/* ---------- Report Card Themes'));

test('each school uses its selected 50/50 or 30/70 weights and keeps older terms stable', () => {
  for (const [preset, expected] of [['50-50', 65], ['30-70', 71]]) {
    const settings = { currentTerm: 'Term 2', currentYear: '2026/2027', reportLayout: 'standard',
      gradingWeightPreset: preset, gradingWeightsByTerm: { 'Term 1__2026/2027': '50-50' } };
    const subjects = [{ id: 'math', name: 'Mathematics' }];
    const context = {
      DB: { get: key => key === 'settings' ? settings : { 'class__Term 2__2026/2027': { pupil: { math: { c: 30, e: 80 } } },
        'class__Term 1__2026/2027': { pupil: { math: { c: 30, e: 80 } } } } },
      KEYS: { settings: 'settings', grades: 'grades' },
      studentsForClassYear: () => [{ id: 'pupil' }],
      reportSubjectsForClass: () => subjects,
      classSubjectSet: () => ({ level: 'early-years', ids: ['math'] }),
      gradeKey: (classId, term, year) => `${classId}__${term}__${year}`,
      getGradeFor: total => total >= 70 ? 3 : 4,
      getRemarkFor: total => total >= 70 ? 'Higher' : 'Lower'
    };
    vm.createContext(context);
    vm.runInContext(scaling + results, context);
    const current = context.computeClassResults('class', 'Term 2', '2026/2027')[0];
    const past = context.computeClassResults('class', 'Term 1', '2026/2027')[0];
    assert.equal(current.entries[0].total, expected);
    assert.equal(current.entries[0].grade, expected >= 70 ? 3 : 4);
    assert.equal(past.entries[0].total, 65);
    assert.equal(context.computeSubjectPositions('class', 'Term 2', '2026/2027').math.pupil.position, 1);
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
