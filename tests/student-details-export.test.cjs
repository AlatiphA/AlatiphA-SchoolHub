const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const section = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('student table, Excel and print share the same filtered rows and column order', () => {
  const students = [
    {id:'2', name:'Zara', admissionId:'002', gender:'F', dob:'2015-01-01', classId:'a', parentPhone:'0240000000'},
    {id:'1', name:'Ama', admissionId:'001', gender:'M', dob:'2014-01-01', classId:'a'}
  ];
  const downloads = [];
  let printed;
  const context = {
    document:{getElementById:id => ({studentClassSelect:{value:'a'},studentSearchInput:{value:''}}[id] || null)},
    getAccessibleClasses:() => [{id:'a',name:'Basic Five'}],
    currentStudentTableRows:() => students,
    studentClassName:() => 'Basic Five',
    calculateStudentAge:() => 11,
    rowActionIcon:() => '<button></button>',
    escapeHtml:value => String(value),
    alert:message => {throw Error(message)},
    STUDENT_TRANSFER_FIELDS:[{key:'name',label:'Full Name'}],
    XLSX:{utils:{aoa_to_sheet:rows => ({rows}),book_new:() => ({sheets:[]}),book_append_sheet:(book,sheet,name) => book.sheets.push({sheet,name})},writeFile:book => downloads.push(book)},
    DB:{get:()=>({schoolName:'Test School'})},KEYS:{settings:'settings'},
    printTableDocument:(title,body,css) => {printed={title,body,css}}
  };
  vm.createContext(context); const disabilityHelpers = fs.readFileSync('app-4.js','utf8'); vm.runInContext(disabilityHelpers.slice(disabilityHelpers.indexOf('const DISABILITY_CATEGORIES'), disabilityHelpers.indexOf('const STUDENT_DETAILS_COLUMNS')), context);
  for (const [start,end] of [
    ['const STUDENT_DETAILS_COLUMNS', 'let pendingStudentImport'],
    ['function studentDetailsValue(st, key)', 'function normalizeRecoveryClassName'],
    ['function studentDetailsTableHtml(rows)', 'function renderStudentDetailsTableLegacy'],
    ['function exportStudentsWorkbook(templateOnly)', 'function readStudentWorkbook(book)'],
    ['function printStudentsDetailsTable()', '/* Replace Staff screen-print behavior']
  ]) vm.runInContext(section(start,end),context);

  const html = context.studentDetailsTableHtml(students);
  const screenHeaders = [...html.matchAll(/<th>(.*?)<\/th>/g)].map(match => match[1]);
  context.exportStudentsWorkbook(false);
  context.printStudentsDetailsTable();

  const excelRows = downloads[0].sheets[0].sheet.rows;
  assert.deepEqual(screenHeaders.slice(0,-1), Array.from(excelRows[0]));
  const printHeaders = [...printed.body.matchAll(/<th scope="col">(.*?)<\/th>/g)].map(match => match[1]);
  assert.deepEqual(screenHeaders.slice(0,-1), printHeaders);
  assert.equal(screenHeaders.at(-1), 'Actions');
  assert.equal(screenHeaders[4], 'Age');
  assert.equal(screenHeaders[7], 'Phone');
  assert.equal(excelRows[1][0], 'Zara');
  assert.equal(excelRows[2][0], 'Ama');
  assert.equal(excelRows[1][4], '11');
  assert.equal(excelRows[1][7], '0240000000');
  assert.equal(excelRows[2][7], '—');
  assert(printed.body.indexOf('Zara') < printed.body.indexOf('Ama'));
  assert.match(printed.body, /<td>11<\/td>/);
  assert.match(printed.body, /<td>0240000000<\/td>/);
  assert.match(html, /<td>0240000000<\/td>/);
  assert.equal(downloads[0].sheets.length, 1);
});
