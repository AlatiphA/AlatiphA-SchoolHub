const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const index = fs.readFileSync('index.html', 'utf8');
const app = fs.readFileSync('app-4.js', 'utf8');

test('staff search stands alone and export controls follow the details table', () => {
  const staffView = index.split('id="view-staff"')[1].split('id="view-classes"')[0];
  assert.ok(staffView.indexOf('id="staffSearch"') < staffView.indexOf('id="staffList"'));
  assert.ok(staffView.indexOf('id="staffList"') < staffView.indexOf('id="exportStaffBtn"'));
  assert.ok(staffView.indexOf('id="exportStaffBtn"') < staffView.indexOf('id="printStaffBtn"'));
  assert.equal((staffView.match(/id="exportStaffBtn"/g) || []).length, 1);
});

test('staff Excel export follows the search while the blank template stays blank', () => {
  const start = app.indexOf('function exportStaffWorkbook(');
  const end = app.indexOf('function staffRowsFromWorkbook(', start);
  assert.ok(start >= 0 && end > start);
  const sheets = [], namedSheets = [];
  const context = {
    canManageStaffWorkspace: () => true,
    StaffTransfer: { columns: () => [{ key: 'name', label: 'Name' }, { key: 'role', label: 'Role' }] },
    STAFF_FIELDS: [], KEYS: { staff: 'staff' },
    DB: { get: () => [{ name: 'Ama', role: 'Teacher' }, { name: 'Kojo', role: 'Secretary' }] },
    document: { getElementById: () => ({ value: 'Teacher' }) },
    XLSX: { utils: {
      aoa_to_sheet: rows => { sheets.push(rows); return {}; },
      book_new: () => ({}), book_append_sheet: (_book, _sheet, name) => namedSheets.push(name)
    }, writeFile: () => {} }, alert: message => { throw Error(message); }
  };
  vm.createContext(context);
  vm.runInContext(app.slice(start, end), context);
  context.exportStaffWorkbook(false);
  assert.deepEqual(JSON.parse(JSON.stringify(sheets[0])), [['Name', 'Role'], ['Ama', 'Teacher']]);
  assert.deepEqual(namedSheets, ['Staff']);
  context.exportStaffWorkbook(true);
  assert.deepEqual(JSON.parse(JSON.stringify(sheets[1])), [['Name', 'Role']]);
  assert.deepEqual(namedSheets, ['Staff', 'Staff', 'Instructions']);
});

test('staff PDF uses matching table data columns and a clean print document', () => {
  const start = app.indexOf('function printStaffDetailsTableOnly(');
  const end = app.indexOf('/* Keep the student table synchronized', start);
  assert.ok(start >= 0 && end > start);
  let print;
  const context = {
    canManageStaffWorkspace: () => true,
    StaffTransfer: { columns: () => [{ key: 'name', label: 'Full name' }, { key: 'role', label: 'Role' }] },
    STAFF_FIELDS: [], KEYS: { staff: 'staff', settings: 'settings' },
    DB: { get: key => key === 'staff'
      ? [{ name: 'Ama', role: 'Teacher' }, { name: 'Kojo', role: 'Secretary' }, { name: 'Esi', role: 'Teacher' }]
      : { schoolName: 'Example School' } },
    document: { getElementById: () => ({ value: 'Teacher' }) },
    escapeHtml: value => String(value),
    printTableDocument: (...args) => { print = args; },
    alert: message => { throw Error(message); }
  };
  vm.createContext(context);
  vm.runInContext(app.slice(start, end), context);
  context.printStaffDetailsTableOnly();
  assert.equal(print[0], 'Staff details');
  assert.match(print[1], /<th scope="col">Full name<\/th><th scope="col">Role<\/th>/);
  assert.match(print[1], /<th scope="row">Ama<\/th><td>Teacher<\/td>/);
  assert.match(print[1], /<th scope="row">Esi<\/th><td>Teacher<\/td>/);
  assert.doesNotMatch(print[1], /Kojo|Actions/);
  assert.match(print[2], /@page\{size:A3 landscape/);
  assert.match(print[2], /text-align:center/);
});
