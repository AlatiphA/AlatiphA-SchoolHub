const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const source=fs.readFileSync(path.join(process.cwd(),'app-4.js'),'utf8');
const storage=source.slice(source.indexOf('const SYNC_OUTBOX_KEY'),source.indexOf('// currentUid'));
const sections={grades:source.slice(source.indexOf("document.getElementById('saveGradesBtn').addEventListener"),source.indexOf('/* ---------- Bulk Grade')),
 attendance:source.slice(source.indexOf("document.getElementById('saveAttendanceBtn').addEventListener('click'"),source.indexOf("document.getElementById('saveTeacherAttendanceBtn').addEventListener")),
 remarks:source.slice(source.indexOf('function saveCurrentRemarks('),source.indexOf("document.getElementById('remarksClassSelect').addEventListener"))};
function context(values=new Map(),denied=false,level='primary'){
 const handlers={},messages=[],rm={attendance:'1',promoted:'',feesDue:'',conduct:'Test conduct',attitude:'',interest:'',comment:'Offline test remark'};
 const c={console:{warn(){},error(){}},navigator:{onLine:false},localStorage:{getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)},stripImagesForLocalStorage:(_,v)=>v,restoreLocalImagesForDbKey:(_,v)=>v,stableSyncJson:JSON.stringify,updateOfflineModeBanner(){},scheduleCloudPush(){},alert:message=>messages.push(message),auditAction(){},prepareAttendanceCorrection:()=>true,canPrintClassReports:id=>id==='c4'&&!denied,renderAttendanceForm(){},requireClassAccess:id=>id==='c4'&&!denied,
 KEYS:{grades:'grades',attendance:'attendance',remarks:'remarks',settings:'settings'},gradeKey:()=> 'c4__term__year',attendanceKey:()=> 'c4__term__year__2026-10-05',attendanceWriteDayType:()=> 'open',attendanceSummary:()=>({summary:{test:{total:1}}}),
 clampScore:v=>Number(v),subjectEntryHasScore:v=>Object.keys(v).length>0,remarksCurrentStudent:()=>({id:'test',name:'Synthetic test pupil'}),classSubjectSet:()=>({level}),
 document:{getElementById:id=>({value:id==='attendanceDate'?'2026-10-05':'c4',addEventListener:(event,fn)=>handlers[id]=fn}),querySelector:()=>({querySelector:s=>({value:s.startsWith('.rm-observation-')?`Observed ${s.slice('.rm-observation-'.length)}`:rm[s.replace('.rm-','').replace('fees','feesDue')],readOnly:s==='.rm-fees'})}),querySelectorAll:selector=>selector.includes('grades')?[{dataset:{student:'test',subject:'math',part:'e'},value:'70'}]:[{dataset:{student:'test'},value:'P'}]}};
 if(!values.has('settings'))values.set('settings',JSON.stringify({currentTerm:'term',currentYear:'year'}));
 vm.createContext(c);vm.runInContext(storage+'\nglobalThis.db=DB;',c);
 return {c,values,handlers,messages,load:name=>vm.runInContext(sections[name],c),get:key=>c.db.get(key,{})};
}
for(const name of ['grades','attendance','remarks']){
 test(name+' saves offline immediately and its data/outbox survive reopening',()=>{
  const f=context();f.load(name);if(name==='remarks')assert.equal(f.c.saveCurrentRemarks(),true);else f.handlers[name==='grades'?'saveGradesBtn':'saveAttendanceBtn']();
  const reopened=context(f.values);assert(Object.keys(reopened.get(name)).length);const out=JSON.parse(f.values.get('arc_sync_outbox_v1'));assert(out.dirty[name].length);assert(out.bases[name]);assert(!f.values.has('arc_sync_journal_v2'));
  if(name==='grades')assert.equal(reopened.get(name).c4__term__year.test.math.e,70);
  if(name==='attendance')assert.equal(reopened.get(name)['c4__term__year__2026-10-05'].entries.test,'P');
  if(name==='attendance')assert.match(f.messages.at(-1),/saved on this device.*Sync Center for cloud confirmation/);
  if(name==='remarks')assert.equal(reopened.get(name).c4__term__year.test.comment,'Offline test remark');
 });
 test(name+' refuses edits outside teacher assigned class',()=>{
  const f=context(new Map(),true);f.load(name);if(name==='remarks')assert.equal(f.c.saveCurrentRemarks(),false);else f.handlers[name==='grades'?'saveGradesBtn':'saveAttendanceBtn']();assert(!f.values.has(name));assert(!f.values.has('arc_sync_outbox_v1'));
 });
}
test('teacher remarks preserves read-only fee balance while saving comment offline',()=>{
 const f=context();f.values.set('remarks',JSON.stringify({c4__term__year:{test:{feesDue:'123.45'}}}));f.load('remarks');f.c.saveCurrentRemarks();assert.equal(f.get('remarks').c4__term__year.test.feesDue,'123.45');
});
test('assigned Nursery/KG teacher can save observations offline with the learner remarks',()=>{
 const f=context(new Map(),false,'early-years');f.load('remarks');assert.equal(f.c.saveCurrentRemarks(),true);
 assert.deepEqual(JSON.parse(JSON.stringify(f.get('remarks').c4__term__year.test.observations)),{
  communication:'Observed communication',participation:'Observed participation',independence:'Observed independence'
 });
 assert(JSON.parse(f.values.get('arc_sync_outbox_v1')).dirty.remarks.length);
});
test('Nursery/KG dropdowns offer area-specific comments and preserve earlier custom wording',()=>{
 const observationSource=source.slice(source.indexOf('const KG_OBSERVATION_BANK ='),source.indexOf('/* ---------- Remarks: one student at a time ---------- */'));
 const c={escapeHtml:value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')};
 vm.createContext(c);vm.runInContext(observationSource+'\nglobalThis.renderKgField=kgObservationField;',c);
 const sample=c.renderKgField('communication','Communication','Expresses ideas clearly during conversations.');
 assert.match(sample,/^<label class="kg-observation-item">Communication/);
 assert.match(sample,/Expresses ideas clearly during conversations\." selected/);
 assert.equal((sample.match(/<option value="[^\"]+"/g)||[]).length,10);
 assert.doesNotMatch(sample,/<textarea/);
 const custom=c.renderKgField('participation','Participation','Joins groups & helps <friends>.');
 assert.match(custom,/Joins groups &amp; helps &lt;friends&gt;\./);
 assert.match(custom,/Joins groups &amp; helps &lt;friends&gt;\." selected/);
});
