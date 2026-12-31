const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync('app-4.js','utf8');
const selectStart=source.indexOf('function fillStaffSelect(');
const selectEnd=source.indexOf('/* ---------- grading & remark bands',selectStart);
const roleStart=source.indexOf('function isTeacherAccountStaffRole(');
const roleEnd=source.indexOf('function clearCreatedTeacherCredentials(',roleStart);

test('Class Teacher picker offers teaching roles and flags an existing support assignment',()=>{
  assert.ok(selectStart>=0&&selectEnd>selectStart&&roleStart>=0&&roleEnd>roleStart);
  const staff=[
    {id:'head',name:'Head',role:'Head Teacher'},
    {id:'teacher',name:'Teacher',role:'Teacher'},
    {id:'assistant',name:'Assistant',role:'Assistant Head Teacher'},
    {id:'security',name:'Security',role:'Security'}
  ];
  const warnings=[];
  const context={DB:{get:()=>staff},KEYS:{staff:'staff'},escapeHtml:String,alert:message=>warnings.push(message)};
  vm.createContext(context);
  vm.runInContext(source.slice(selectStart,selectEnd)+source.slice(roleStart,roleEnd),context);
  const selector={innerHTML:''};
  context.fillStaffSelect(selector,'',true);
  for(const id of ['head','teacher','assistant'])assert.match(selector.innerHTML,new RegExp(`value="${id}"`));
  assert.doesNotMatch(selector.innerHTML,/value="security"/);
  context.fillStaffSelect(selector,'security',true);
  assert.match(selector.innerHTML,/value="security" selected>.*Ineligible role/);
  context.fillStaffSelect(selector,'removed-staff',true);
  assert.match(selector.innerHTML,/value="removed-staff" selected>Missing Staff record/);
  assert.equal(context.validClassTeacherSelection('security'),false);
  assert.equal(context.validClassTeacherSelection('teacher'),true);
  assert.equal(context.validClassTeacherSelection(''),true);
  assert.equal(warnings.length,1);
});
