const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('app-4.js', 'utf8');
const helper = source.slice(source.indexOf('function settleRecordRow('), source.indexOf('function calculateStudentAge('));

test('student and staff edits return to the same record, regardless of its row number', () => {
  for (const listId of ['studentList', 'staffList']) {
    const actions = [];
    const rows = ['first', 'edited', 'next'].map(id => ({
      dataset: { recordId: id }, isConnected: true,
      scrollIntoView: () => actions.push(`scroll:${id}`),
      focus: () => actions.push(`focus:${id}`),
      querySelector: () => ({ focus: () => actions.push(`input:${id}`) })
    }));
    const list = { querySelectorAll: () => rows };
    const context = {
      document: { getElementById: id => id === listId ? list : null },
      requestAnimationFrame: fn => fn()
    };
    vm.createContext(context);
    vm.runInContext(helper, context);
    context.settleRecordRow(listId, 'edited', 'saved');
    assert.deepEqual(actions, ['scroll:edited', 'focus:edited']);
    actions.length = 0;
    context.settleRecordRow(listId, 'next', 'edit');
    assert.deepEqual(actions, ['scroll:next', 'input:next']);
  }
});

test('a renamed record hidden by a search explains why it left the list', () => {
  const count = { textContent: 'Showing 1 of 1' };
  let scrolled = false;
  const list = { querySelectorAll: () => [], scrollIntoView: () => { scrolled = true; } };
  const context = { document: { getElementById: id => id === 'studentList' ? list : count } };
  vm.createContext(context);
  vm.runInContext(helper, context);
  context.settleRecordRow('studentList', 'renamed', 'saved');
  assert.match(count.textContent, /outside this search or class filter/);
  assert.equal(scrolled, true);
});

test('staff save updates only the edited row and preserves its position', () => {
  const handler = source.slice(source.indexOf("  list.querySelectorAll('.save-staff')"), source.indexOf("  list.querySelectorAll('.del-staff')"));
  const records = [{ id: 'staff-a', name: 'Old name', staffId: 'S-1' }, { id: 'staff-b', name: 'Next person', staffId: 'S-2' }];
  const calls = [];
  const fields = { '.edit-staff-name': 'Updated name', '.edit-staff-staffId': 'S-1', '.edit-staff-role': 'Teacher' };
  const row = { innerHTML: '', focus: () => calls.push('focus edited row'), querySelector: selector => selector === '.edit-staff-validation'
    ? { textContent: '', classList: { add() {}, remove() {} } }
    : { value: fields[selector] } };
  const button = { dataset: { id: 'staff-a' }, closest: () => row, addEventListener: (_event, callback) => { button.click = callback; } };
  const context = {
    list: { querySelectorAll: selector => selector === '.save-staff' ? [button] : [] }, canManageStaffWorkspace: () => true,
    DB: { get: () => records, set() {} }, KEYS: { staff: 'staff' }, STAFF_FIELDS: [{ key: 'staffId' }],
    auditAction() {}, renderStaff: () => calls.push('render'), renderClasses: () => calls.push('classes'),
    refreshHeadTeacherSelect: () => calls.push('refresh signatory'), staffListDisplayHtml: st => `<strong>${st.name}</strong>`,
    bindStaffDisplayActions: () => calls.push('bind row'),
    settleRecordRow: (list, id, mode) => calls.push(`${list}:${id}:${mode}`), editingStaffId: 'staff-a', savingStaffId: null,
    columns: [{key:'name'}]
  };
  vm.createContext(context);
  vm.runInContext(handler, context);
  button.click();
  assert.equal(records[0].name, 'Updated name');
  assert.equal(records[1].name, 'Next person');
  assert.equal(row.innerHTML, '<strong>Updated name</strong>');
  assert.deepEqual(calls, ['bind row', 'classes', 'refresh signatory', 'focus edited row']);
});

test('failed staff persistence keeps the edit form and allows retry', () => {
  const handler = source.slice(source.indexOf("  list.querySelectorAll('.save-staff')"), source.indexOf("  list.querySelectorAll('.del-staff')"));
  const record = { id: 'staff-a', name: 'Old name', staffId: 'S-1' };
  const validation = { textContent: '', classList: { add() {}, remove() {} } };
  const row = { innerHTML: 'original form', querySelector: selector => selector === '.edit-staff-validation' ? validation : { value: ({'.edit-staff-name':'Updated name','.edit-staff-staffId':'S-1','.edit-staff-role':'Teacher'})[selector] } };
  const button = { dataset: { id: 'staff-a' }, disabled: false, closest: () => row, addEventListener: (_event, callback) => { button.click = callback; } };
  const context = { list: { querySelectorAll: () => [button] }, canManageStaffWorkspace: () => true,
    DB: { get: () => [record], set: () => { throw new Error('storage full'); } }, KEYS: { staff: 'staff' }, STAFF_FIELDS: [{ key: 'staffId' }],
    editingStaffId: 'staff-a', savingStaffId: null };
  vm.createContext(context);
  vm.runInContext(handler, context);
  button.click();
  assert.equal(record.name, 'Old name');
  assert.equal(row.innerHTML, 'original form');
  assert.equal(button.disabled, false);
  assert.equal(context.savingStaffId, null);
  assert.match(validation.textContent, /could not save/i);
});
