const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('navigation-drawer.js', 'utf8');
const groupLiteral = source.match(/const groups = (\[[\s\S]*?\]);\n  const labels/);
assert.ok(groupLiteral);
const destinations = vm.runInNewContext(`(${groupLiteral[1]})`).flatMap(([, views]) => views);
const app = fs.readFileSync('app-4.js', 'utf8');
const viewsLiteral = app.match(/const views = (\[[^;]+\]);/);
assert.ok(viewsLiteral);
const existingViews = vm.runInNewContext(`(${viewsLiteral[1]})`);
assert.deepEqual([...destinations].sort(), [...existingViews].sort());
const start = source.indexOf('  function allowed(view) {');
const end = source.indexOf('\n  function updateIdentity()', start);
assert.ok(start >= 0 && end > start);
const allowedSource = source.slice(start, end);
const canSee = (view, role, collector = false, guest = false) => vm.runInNewContext(`${allowedSource};allowed(${JSON.stringify(view)})`, {
  isTeacher: () => role === 'teacher',
  isHeadTeacher: () => role === 'headteacher',
  isActiveGuest: () => guest,
  canCollectSchoolFees: () => collector || role === 'headteacher',
  cards: new Map([['setup', {headteacherOnly:true}], ['admissions', {headteacherOnly:true}], ['staff', {headteacherOnly:true}], ['fees', {headteacherOnly:true}]])
});

assert.equal(canSee('students', 'teacher'), true);
assert.equal(canSee('setup', 'teacher'), false);
assert.equal(canSee('admissions', 'teacher'), false);
assert.equal(canSee('staff', 'teacher'), false);
assert.equal(canSee('fees', 'teacher'), false);
assert.equal(canSee('fees', 'teacher', true), true);
assert.equal(canSee('parent-portal', 'teacher'), true);
assert.equal(canSee('school-chat', 'teacher'), true);
assert.equal(canSee('outgoing-mail', 'teacher'), false);
assert.equal(canSee('setup', 'headteacher'), true);
assert.equal(canSee('admissions', 'headteacher'), true);
assert.equal(canSee('billing', 'headteacher'), true);
assert.equal(canSee('parent-portal', 'guest', false, true), false);
assert.equal(canSee('staff', 'guest', false, true), true);
assert.equal(canSee('billing', 'guest', false, true), false);
assert.equal(canSee('admissions', 'guest', false, true), false);

const html = fs.readFileSync('index.html', 'utf8');
for (const id of ['schoolHubMenuBtn', 'schoolHubDrawer', 'schoolHubDrawerBackdrop', 'schoolHubDrawerNav', 'schoolHubDrawerProfileHost']) {
  assert.match(html, new RegExp(`id="${id}"`));
}
assert.match(html, /<script src="navigation-drawer\.js"><\/script>/);
assert.equal((html.match(/id="profileBtn"/g) || []).length, 1);
assert.match(source, /profileHost\.append\(profileMenu\)/);
assert.match(source, /window\.refreshSchoolHubDrawer = refresh/);
assert.match(source, /window\.openSchoolHubDrawer = open/);
console.log('navigation drawer roles and existing-control integration: PASS');
