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

test('staff save refreshes the edited person and keeps that identity in view', () => {
  const handler = source.slice(source.indexOf("  list.querySelectorAll('.save-staff')"), source.indexOf("  list.querySelectorAll('.del-staff')"));
  const records = [{ id: 'staff-a', name: 'Old name', staffId: 'S-1' }, { id: 'staff-b', name: 'Next person', staffId: 'S-2' }];
  const calls = [];
  const fields = { '.edit-staff-name': 'Updated name', '.edit-staff-staffId': 'S-1', '.edit-staff-role': 'Teacher' };
  const row = { querySelector: selector => selector === '.edit-staff-validation'
    ? { textContent: '', classList: { add() {}, remove() {} } }
    : { value: fields[selector] } };
  const button = { dataset: { id: 'staff-a' }, closest: () => row, addEventListener: (_event, callback) => { button.click = callback; } };
  const context = {
    list: { querySelectorAll: () => [button] }, canManageStaffWorkspace: () => true,
    DB: { get: () => records, set() {} }, KEYS: { staff: 'staff' }, STAFF_FIELDS: [{ key: 'staffId' }],
    auditAction() {}, renderStaff: () => calls.push('render'), renderClasses: () => calls.push('classes'),
    settleRecordRow: (list, id, mode) => calls.push(`${list}:${id}:${mode}`), editingStaffId: 'staff-a'
  };
  vm.createContext(context);
  vm.runInContext(handler, context);
  button.click();
  assert.equal(records[0].name, 'Updated name');
  assert.equal(records[1].name, 'Next person');
  assert.deepEqual(calls, ['render', 'classes', 'staffList:staff-a:saved']);
});
