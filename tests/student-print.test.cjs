const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const printSource = source.slice(source.indexOf('function printTableDocument('), source.indexOf('/* Replace Staff screen-print behavior'));

for (const size of [2, 70]) test(`student print includes all ${size} current learners in one continuous table`, () => {
  const hosts = [], styles = [], alerts = [];
  const students = Array.from({ length: size }, (_, index) => ({ id: `p${index}`, classId: 'a', name: `Learner ${index + 1}`, admissionId: `${index + 1}` }));
  students.push({ id: 'other', classId: 'b', name: 'Other class learner', admissionId: 'B' });
  const context = {
    document: {
      title: 'SchoolHub',
      getElementById: id => id === 'studentClassSelect' ? { value: 'a' } : null,
      createElement: tag => ({tag, remove() {this.removed = true;}}),
      head: {appendChild: style => styles.push(style)},
      body: {classList: {add() {}, remove() {}}, appendChild: host => hosts.push(host)}
    },
    window: {addEventListener() {}, removeEventListener() {}, print() {}},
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
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].id, 'schoolhubTablePrintHost');
  assert.equal(styles[0].media, 'print');
  const html = hosts[0].innerHTML + styles[0].textContent;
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
  const hosts = [], styles = [], alerts = [], listeners = {}, classes = new Set();
  const students = Array.from({length: 80}, (_, index) => ({name: `Learner ${index + 1}`, classId: 'a'}));
  const context = {
    document: {
      title: 'SchoolHub',
      getElementById: id => ({studentClassSelect: {value: 'a'}, studentSearchInput: {value: 'Learner 7'}}[id] || null),
      createElement: tag => ({tag, remove() {this.removed = true;}}),
      head: {appendChild: style => styles.push(style)},
      body: {classList: {add: value => classes.add(value), remove: value => classes.delete(value)}, appendChild: host => hosts.push(host)}
    },
    window: {addEventListener(type, handler) {listeners[type] = handler;}, removeEventListener(type) {delete listeners[type];}, print() {this.printed = true;}},
    DB: {get: () => ({schoolName: 'School'})}, KEYS: {settings: 'settings'},
    getAccessibleClasses: () => [{id: 'a', name: 'Class A'}],
    currentStudentTableRows: () => students.filter(student => student.name.includes('7')),
    STUDENT_DETAILS_COLUMNS: [{key: 'name', label: 'Full Name'}, {key: 'classId', label: 'Class'}],
    studentDetailsValue: (student, key) => student[key],
    escapeHtml: value => String(value), alert: message => alerts.push(message),
    setTimeout: () => 1, clearTimeout: () => {}
  };
  vm.createContext(context); vm.runInContext(printSource, context); context.printStudentsDetailsTable();
  const html = hosts[0].innerHTML;
  assert.match(html, /Learner 7/);
  assert.match(html, /Learner 70/);
  assert.doesNotMatch(html, /Learner 80/);
  assert.match(html, /Search: Learner 7/);
  assert.equal(context.window.printed, true);
  assert.equal(classes.has('schoolhub-table-print-mode'), true);
  assert.equal(context.document.title, 'Student details · Class A');
  listeners.afterprint();
  assert.equal(hosts[0].removed, true);
  assert.equal(styles[0].removed, true);
  assert.equal(classes.has('schoolhub-table-print-mode'), false);
  assert.equal(context.document.title, 'SchoolHub');
  assert.equal(alerts.length, 0);
});

test('Samsung early afterprint retains the student print document until fallback', () => {
  const hosts=[],styles=[],classes=new Set(),listeners={},timers=[];
  const context={
    navigator:{userAgent:'Mozilla/5.0 SamsungBrowser/26.0 Chrome/122.0'},
    document:{title:'SchoolHub',createElement:()=>({remove(){this.removed=true;}}),head:{appendChild:node=>styles.push(node)},body:{classList:{add:name=>classes.add(name),remove:name=>classes.delete(name)},appendChild:node=>hosts.push(node)}},
    window:{addEventListener:(name,fn)=>listeners[name]=fn,removeEventListener:name=>delete listeners[name],print(){listeners.afterprint?.();}},
    setTimeout:(fn,ms)=>{timers.push({fn,ms});return timers.length;},clearTimeout(){},alert(){throw Error('Print failed');}
  };
  vm.createContext(context);vm.runInContext(printSource,context);
  context.printTableDocument('Student details','<table><tr><td>Only this table</td></tr></table>','@page{size:A4 landscape}');
  assert.equal(listeners.afterprint,undefined);
  assert.equal(hosts[0].removed,undefined);
  assert.equal(classes.has('schoolhub-table-print-mode'),true);
  assert.equal(context.document.title,'Student details');
  assert.equal(timers[0].ms,600000);
  timers[0].fn();
  assert.equal(hosts[0].removed,true);
  assert.equal(styles[0].removed,true);
  assert.equal(context.document.title,'SchoolHub');
});
