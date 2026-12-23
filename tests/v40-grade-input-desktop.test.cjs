const fs = require('node:fs');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const app = fs.readFileSync('app-4.js', 'utf8');
for (const file of ['style-3.css', 'public/style-3.css']) {
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /#view-grades table\.grades-table\{min-width:1380px;\}/);
}
for (const file of ['ui-polish.css', 'public/ui-polish.css']) {
  const css = fs.readFileSync(file, 'utf8');
  assert.match(css, /#app #view-grades table\.grades-table\{[^}]*table-layout:fixed;[^}]*min-width:calc\(var\(--grade-name-width\) \+ var\(--grade-score-total,192px\)\)/);
  assert.match(css, /#app #view-grades table\.grades-table input\{[^}]*min-width:0;max-width:100%/);
  assert.match(css, /#app #view-attendance #attendanceModeBar \.attendance-mode\.hidden\{display:none;\}/);
  assert.match(css, /#app \.attendance-mode\.active\{background:var\(--gold\);color:var\(--on-accent\);border-color:var\(--gold\);\}/);
}
assert.match(app, /--grade-score-total:\$\{scoreColumns \* 96\}px/);
assert.match(app, /<colgroup><col class="grade-name-column">/);

const start = app.indexOf('function canMarkStaffAttendance()');
const end = app.indexOf('\nfunction accessibleClassIds()', start);
assert(start >= 0 && end > start);
const check = (staff, member, uid='teacher') => vm.runInNewContext(app.slice(start,end)+';canMarkStaffAttendance()', {
  currentRole:'teacher',currentStatus:'active',currentUserData:member,currentUid:uid,
  isHeadTeacher:()=>false,isTeacher:()=>true,KEYS:{staff:'staff'},DB:{get:()=>staff}
});
const assistant = {id:'staff-1',userUid:'teacher',role:'Assistant Head Teacher'};
const grant = {staffId:'staff-1',canMarkStaffAttendance:true};
assert.equal(check([assistant], grant), true);
assert.equal(check([assistant], {...grant,canMarkStaffAttendance:false}), false);
assert.equal(check([{...assistant,role:'Teacher'}], grant), false);
assert.equal(check([{...assistant,userUid:'another'}], grant), false);
assert.equal(check([], grant), false);
console.log('grade column sizing and staff attendance visibility regression: PASS');
