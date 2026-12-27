const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const app=read('app-4.js'),start=app.indexOf('const DISABILITY_CATEGORIES'),end=app.indexOf('const STUDENT_DETAILS_COLUMNS');
const box={escapeHtml:v=>String(v)};
vm.runInNewContext(app.slice(start,end)+';Object.assign(this,{DISABILITY_CATEGORIES,disabilityLabel,disabilityOptions,importedDisability,studentDisability,disabilityFields});',box);
const names=['None','Visual','Hearing','Speech','Physical','Intellectual','Autism','Chronic Health (e.g. Epilepsy)','Multiple Disabilities','Other'];
const labels=html=>[...html.matchAll(/>([^<]*)<\/option>/g)].map(m=>m[1]);
const selected=html=>(html.match(/value="([^"]*)" selected/)||[])[1];
test('both forms offer the categories in order',()=>{
  assert.deepEqual(labels(box.disabilityOptions('')),['Select',...names]);
  const select=read('index.html').match(/<select id="newStudentDisability">(.*?)<\/select>/)[1];
  assert.deepEqual(labels(select),['Select',...names]);
});
test('saved and earlier values stay selected unchanged',()=>{
  for(const value of [...names,'Yes','No'])assert.equal(selected(box.disabilityOptions(value)),value);
  assert.equal(box.disabilityLabel(''),'');
});
test('import does not guess or downgrade',()=>{
  for(const name of names)assert.equal(box.importedDisability(name).value,name);
  assert.equal(box.importedDisability('').value,'');
  assert.equal(box.importedDisability(box.disabilityLabel('Yes')).value,'Yes');
  assert.equal(box.importedDisability('Yes','Visual').value,'');
  assert.ok(box.importedDisability('No','Visual').issue);
  assert.equal(box.importedDisability('None','No').value,'No');
  assert.ok(box.importedDisability('Select').issue);
});
test('category survives older app edits',()=>{
  for(const name of names)assert.equal(box.studentDisability(box.disabilityFields(name)),name);
  const saved={...box.disabilityFields('Visual'),name:'A'};
  assert.equal(box.studentDisability({...saved,name:'B'}),'Visual');
  assert.equal(box.studentDisability({...saved,disability:'No'}),'No');
  for(const old of ['Yes','No',''])assert.equal(box.studentDisability({disability:old}),old);
});
test('an older app saving a student leaves the category in the cloud',()=>{
  const server=read('functions/safety.js');
  const merge=server.slice(server.indexOf('function mergeEdit('),server.indexOf('function reportStaff('));
  const ctx={equal:(a,b)=>JSON.stringify(a)===JSON.stringify(b),object:x=>x!==null&&typeof x==='object'&&!Array.isArray(x),badKey:()=>false};
  vm.runInNewContext(merge+';this.mergeEdit=mergeEdit;',ctx);
  const base={id:'1',name:'A',disability:'No'};
  const merged=ctx.mergeEdit(base,{...base,name:'B'},{id:'1',name:'A',disability:'Yes',disabilityCategory:'Visual'},()=>{});
  assert.equal(merged.disabilityCategory,'Visual');
  assert.equal(merged.disability,'Yes');
});
