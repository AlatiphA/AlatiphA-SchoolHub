const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const classSource = source.slice(source.indexOf('function getAccessibleClasses()'), source.indexOf('function getAccessibleStudents('));

test('class choices use Nursery/KG, Primary, JHS order without changing records or access', () => {
  const classes = [
    { id: 'j2', name: 'JHS 2', level: 'jhs' },
    { id: 'p2', name: 'Primary 2', level: 'primary' },
    { id: 'kg', name: 'KG One', level: 'early-years' },
    { id: 'j1', name: 'JHS 1', level: 'jhs' },
    { id: 'p1', name: 'Primary 1', level: 'primary' }
  ];
  const context = { accessibleClassIds: () => ['j2', 'p2', 'kg', 'j1'], DB: { get: () => classes }, KEYS: { classes: 'classes' } };
  vm.createContext(context);
  vm.runInContext(classSource, context);
  assert.deepEqual(Array.from(context.getAccessibleClasses(), item => item.id), ['kg', 'p2', 'j1', 'j2']);
  assert.deepEqual(classes.map(item => item.id), ['j2', 'p2', 'kg', 'j1', 'p1']);
});
