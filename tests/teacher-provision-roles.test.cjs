const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const app = fs.readFileSync('app-4.js', 'utf8');
const roleStart = app.indexOf('function isTeacherAccountStaffRole(');
const roleEnd = app.indexOf('function clearCreatedTeacherCredentials(', roleStart);
const optionsStart = app.indexOf("staffSelect.innerHTML='<option value=\"\">Select a Staff member</option>'");
const optionsEnd = app.indexOf('if([...staffSelect.options]', optionsStart);

test('account selector offers teaching roles, excludes support staff and disables linked records', () => {
  assert.ok(roleStart >= 0 && roleEnd > roleStart && optionsStart >= 0 && optionsEnd > optionsStart);
  const staffSelect = { innerHTML: '' };
  const context = {
    staffSelect,
    staff: [
      { id: 'teacher', name: 'Teacher', role: 'Teacher', email: 'teacher@example.test' },
      { id: 'assistant', name: 'Assistant', role: 'Assistant Head Teacher', email: 'assistant@example.test' },
      { id: 'head-role', name: 'Head role', role: 'Head Teacher', email: 'head-role@example.test' },
      { id: 'owner', name: 'Current Head', role: 'Head Teacher', email: 'owner@example.test', userUid: 'owner' },
      { id: 'no-email', name: 'No email', role: 'Teacher', email: '' },
      { id: 'security', name: 'Security', role: 'Other', email: 'security@example.test' }
    ],
    currentUserData: { staffId: 'owner', email: 'owner@example.test' },
    escapeHtml: value => String(value)
  };
  vm.createContext(context);
  vm.runInContext(app.slice(roleStart, roleEnd) + app.slice(optionsStart, optionsEnd), context);
  const options = staffSelect.innerHTML;
  for (const id of ['teacher', 'assistant', 'head-role']) assert.match(options, new RegExp(`value="${id}"(?! disabled)`));
  assert.match(options, /value="owner" disabled/);
  assert.match(options, /value="no-email" disabled/);
  assert.doesNotMatch(options, /value="security"/);
});
