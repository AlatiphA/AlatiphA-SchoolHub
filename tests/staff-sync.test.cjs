const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync('app-4.js', 'utf8');
test('cloud staff without embedded IDs survive merging as distinct records', () => {
  const ctx = vm.createContext({ DB: {get: () => []}, KEYS: {staff:'staff'}, getCachedLocalImage:()=>'', imageCacheKey:()=>'', isDataImage:()=>false });
  vm.runInContext(source.slice(source.indexOf('function mergeLocalImage('),source.indexOf('function classIdsForCloudSync(')) + source.slice(source.indexOf('function mergeRecordsById('),source.indexOf('function mergeKeyedData(')),ctx);
  const records = Array.from({length:11}, (_,i) => ctx.mergeLocalImage('staff', {name:'Staff '+i, ...(i < 7 ? {id:'id'+i} : {})}, 'id'+i));
  assert.equal(ctx.mergeRecordsById([],records).length,11);
  assert.equal(ctx.mergeLocalImage('staff',{id:'stale',name:'Person'},'real').id,'real');
});
test('partial staff sync has no direct collection upsert or inferred deletion', () => {
  assert.doesNotMatch(source,/function syncCollectionArray\(/);
  const branch=source.slice(source.indexOf('function performFieldPush('),source.indexOf('function syncableFields('));
  assert.doesNotMatch(branch,/batch\.delete|\.collection\('staff'\)\.doc/);
});
test('staff push sends only dirty staff records through conflict protected saves', () => {
  const branch=source.slice(source.indexOf('function performFieldPush('),source.indexOf('function syncableFields('));
  assert.match(branch,/\['classes','subjects','staff','students'\]\.includes\(field\)/);
  assert.match(branch,/dirtyArrayRecords\(match\.key, value/);
  assert.match(branch,/safetyCall\('saveSchoolEntity'/);
  assert.doesNotMatch(branch,/syncCollectionArray\(/);
});
