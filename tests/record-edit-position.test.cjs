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

test('signature upload keeps the Staff edit form and does not rebuild the list twice', async () => {
  const handler = source.slice(source.indexOf("  list.querySelectorAll('.edit-staff-signature-input')"), source.indexOf("  list.querySelectorAll('.save-staff')"));
  const staff = [{ id: 'staff-a', name: 'Staff member', signature: '', signatureStoragePath: '' }];
  const events = [], form = { value: 'Unsaved staff details' };
  const row = { querySelector: selector => selector === '.remove-staff-signature' ? null : form };
  const input = {
    files: [{ name: 'signature.png' }], dataset: { staff: 'staff-a' }, disabled: false,
    closest: () => row,
    addEventListener: (_event, callback) => { input.change = callback; }
  };
  const context = {
    list: { querySelectorAll: selector => selector === '.edit-staff-signature-input' ? [input] : [] },
    DB: { get: () => staff, set: () => events.push('saved') }, KEYS: { staff: 'staff' },
    schoolAssetPath: () => 'school/signature', imageCacheKey: () => 'staff:staff-a',
    fileToDataUrl: async () => 'data:image/png;base64,PHOTO', isDataImage: () => true,
    cacheLocalImageWithMeta: async () => {}, uploadSchoolAsset: async () => 'https://example.org/signature',
    persistStaffSignature: async () => {}, upsertImageManifest: async () => {}, removeStoragePath: async () => {},
    FIREBASE_ENABLED: true, currentSchoolId: 'school-1',
    updateStaffSignaturePreview: () => events.push('updated preview'),
    staffSignatureStatus: (_row, message) => events.push(message),
    auditAction: () => events.push('audit'), bindStaffSignatureRemoval() {},
    renderStaff: () => events.push('render'), console: { warn() {} }
  };
  vm.createContext(context);
  vm.runInContext(handler, context);
  const upload = input.change({ target: input });
  await input.change({ target: input });
  await upload;
  assert.equal(form.value, 'Unsaved staff details');
  assert.equal(staff[0].signature, 'data:image/png;base64,PHOTO');
  assert.equal(staff[0].signatureStoragePath, 'school/signature');
  assert.equal(input.disabled, false);
  assert.equal(events.filter(event => event === 'saved').length, 2);
  assert.equal(events.filter(event => event === 'audit').length, 1);
  assert.equal(events.filter(event => event === 'render').length, 0);
  assert.match(events.at(-1), /Check Sync Center/);
});

test('removing a staff signature updates only its preview and keeps the edit form', async () => {
  const helpers = source.slice(source.indexOf('function updateStaffSignaturePreview('), source.indexOf('const STAFF_FIELDS ='));
  const events = [];
  const staff = [{ id: 'staff-a', name: 'Staff member', signature: 'data:image/png;base64,OLD', signatureStoragePath: 'old/path' }];
  const image = { remove: () => events.push('removed image') };
  const button = {
    dataset: { id: 'staff-a' }, disabled: false,
    closest: () => row, remove: () => events.push('removed button'),
    addEventListener: (_event, callback) => { button.click = callback; }
  };
  const controls = { querySelector: selector => selector === '.staff-signature-preview' ? image : selector === '.remove-staff-signature' ? button : null };
  const status = { textContent: '' };
  const row = { querySelector: selector => selector === '.staff-signature-controls' ? controls : selector === '.staff-signature-status' ? status : null,
    editValue: 'Keep unsaved details' };
  const context = {
    canManageStaffWorkspace: () => true, DB: { get: () => staff, set: () => events.push('saved') }, KEYS: { staff: 'staff' },
    FIREBASE_ENABLED: true, currentSchoolId: 'school-1',
    removeCachedLocalImage: () => {}, imageCacheKey: () => 'staff:staff-a',
    removeStoragePath: async () => {}, removeStorageFile: async () => {}, persistStaffSignature: async () => {}, removeImageManifest: async () => {},
    auditAction: () => events.push('audit'), renderStaff: () => events.push('render'), console: { warn() {} }
  };
  vm.createContext(context);
  vm.runInContext(helpers, context);
  context.bindStaffSignatureRemoval(button);
  await button.click();
  assert.equal(staff[0].signature, '');
  assert.equal(staff[0].signatureStoragePath, '');
  assert.equal(row.editValue, 'Keep unsaved details');
  assert.deepEqual(events, ['saved', 'removed image', 'removed button', 'audit']);
  assert.match(status.textContent, /Check Sync Center/);
});

test('successful Staff dialog save closes the editor and refreshes only its list row', () => {
  const dialogSource = fs.readFileSync('record-edit-dialogs.js', 'utf8');
  const finish = dialogSource.slice(dialogSource.indexOf(' function finishStaffSave('), dialogSource.indexOf(' function mount(', dialogSource.indexOf(' function finishStaffSave(')));
  const events = [];
  const row = { dataset: { recordId: 'staff-a' }, focus: () => events.push('focus row') };
  const list = { querySelectorAll: () => [row] };
  const context = {
    active: { kind: 'staff', id: 'staff-a' },
    detach: () => { events.push('close dialog'); return {}; },
    document: { getElementById: () => list },
    staffListDisplayHtml: staff => `<strong>${staff.name}</strong>`,
    bindStaffDisplayActions: () => events.push('bind row'),
    restoreFocus: () => events.push('restore focus'),
    renderStaff: () => events.push('render')
  };
  vm.createContext(context);
  vm.runInContext(finish, context);
  assert.equal(context.finishStaffSave('staff-a', { name: 'Updated name' }), true);
  assert.equal(row.innerHTML, '<strong>Updated name</strong>');
  assert.deepEqual(events, ['close dialog', 'bind row', 'focus row']);
});
