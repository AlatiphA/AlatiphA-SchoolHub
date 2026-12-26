const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync('app-4.js','utf8');

function fixture(){
 const saved=[],calls=[],data={staff:[{id:'h',name:'Head',email:'head@example.test',role:'Head Teacher'}],settings:{}};
 let finish,reject;
 const pending=new Promise((yes,no)=>{finish=yes;reject=no;});
 const ctx={currentUid:'head',currentSchoolId:'school',currentUserData:{email:'head@example.test'},isHeadTeacher:()=>true,
  firebase:{auth:()=>({currentUser:{email:'head@example.test'}})},KEYS:{staff:'staff',settings:'settings'},
  DB:{get:key=>structuredClone(data[key]),set:(key,value,options)=>{data[key]=structuredClone(value);saved.push({key,options});}},
  stripImagesForCloud:(_,record)=>record,safetyCall:(name,payload)=>{calls.push({name,payload});return pending;}};
 vm.createContext(ctx);
 vm.runInContext(source.slice(source.indexOf('function ensureHeadTeacherStaffRecord('),source.indexOf('function teacherAttendanceSummary(')),ctx);
 return {ctx,data,saved,calls,finish,reject};
}
test('Head Teacher link waits for server confirmation before changing local Staff',async()=>{
 const f=fixture(),operation=f.ctx.ensureHeadTeacherStaffRecord();
 assert.equal(f.saved.length,0);assert.equal(f.calls[0].name,'ensureHeadStaffLink');
 assert.equal(f.calls[0].payload.base.userUid,undefined);
 f.finish({saved:true});await operation;
 assert.equal(f.data.staff[0].userUid,'head');assert.equal(f.data.settings.headTeacherId,'h');
 assert.equal(f.saved.find(item=>item.key==='staff').options.skipCloudSync,true);
});
test('rejected Staff link keeps the existing local record',async()=>{
 const f=fixture(),operation=f.ctx.ensureHeadTeacherStaffRecord();
 f.reject(Error('conflict'));await assert.rejects(operation,/conflict/);
 assert.equal(f.saved.length,0);assert.equal(f.data.staff[0].userUid,undefined);
});
