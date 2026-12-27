const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync(`${__dirname}/../app-4.js`, 'utf8');
function fixture({ theme = 'premium', failDraw = false, failOutput = false, enough = true } = {}) {
  const deductions = [], downloads = [], requests = [];
  const context = vm.createContext({
    window: { jspdf: { jsPDF: class { addPage() {} output() { if (failOutput) throw Error('serialization failed'); return {}; } } } },
    sessionGeneration: 1, currentUid: 'head', currentSchoolId: 'school', isCurrentSession: () => true,
    DB: { get: () => ({}) }, KEYS: { settings: 'settings', grades: 'grades' },
    gradeKey: () => 'grade', reportReadinessFor: result => ({ status: result.entries?.length ? 'ready' : 'no-scores', missing: [] }),
    gradingWeights: () => ({ class: 50, exam: 50 }),
    getReportTheme: () => ({ id: theme }),
    reportSubjectsForClass: () => [],
    ensureCreditsAvailable: async () => enough,
    consumeReportCredits: async (n, id, reportType) => { requests.push({ n, reportType }); if (reportType !== 'bw-single') deductions.push(n); },
    crypto: {randomUUID: () => 'test-generation-id'}, enforceGuestTrial: () => true, requireParentReportAccess:async()=>true,confirmParentReportCompleteness:()=>true, isActiveGuest: () => false,
    loadReportFeeBalances: async () => ({balances:{one:12345}}),
    prepareReportAssets: async () => ({}), prepareSharedReportAssets:async()=>({}),
    drawReportPage: () => { if (failDraw) throw Error('render failed'); },
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    document: { createElement: () => ({ click() { downloads.push(this.download); } }) },
    setTimeout: fn => fn(), alert() {}, console
  });
  vm.runInContext(app.slice(app.indexOf('async function mapReportAssetsWithLimit('),app.indexOf('function clearReportAssetCheck(')),context);
  const feeSource=fs.readFileSync(`${__dirname}/../fees.js`,'utf8');
  vm.runInContext(feeSource.slice(feeSource.indexOf('function reportFeeRemarks('),feeSource.indexOf('async function refreshRemarksFeeBalance(')),context);
  vm.runInContext(app.slice(app.indexOf('function reportPdfConstructor('), app.indexOf('/* ---------- utils ---------- */')), context);
  context.showPreparedReport = (url, filename) => downloads.push(filename);
  const student = { entries: [{}], student: { id: 'one', name: 'Test Student' } };
  return { context, deductions, downloads, student, requests };
}
test('premium and batch reports are paid; Black & White singles request the server allowance', async () => {
  const f = fixture();
  await f.context.generateSinglePDF(f.student);
  assert.deepEqual(f.deductions, [1]);
  const bw = fixture({ theme: 'bw' });
  await bw.context.generateSinglePDF(bw.student);
  assert.deepEqual(bw.deductions, []);
  assert.deepEqual(bw.requests, [{n:1, reportType:'bw-single'}]);
  await bw.context.generateBatchPDF([bw.student, bw.student, { entries: [], student:{id:'blocked',name:'No Scores'} }], {}, 3, {name:'JHS 1'}, {});
  assert.deepEqual(bw.deductions, [2]);
  assert.equal(bw.downloads.length, 2);
  assert.equal(bw.downloads[1], 'JHS_1_report_cards.pdf');
});
test('batch bills ready and approved partial learners, and excludes learners with no scores', async () => {
  const f=fixture();
  const partial={entries:[],student:{id:'partial',name:'Partially Assessed'}};
  const blocked={entries:[],student:{id:'blocked',name:'No Scores'}};
  f.context.reportReadinessFor=result=>({status:result.student.id==='partial'?'incomplete':result.student.id==='blocked'?'no-scores':'ready',missing:['Exam']});
  f.context.confirmParentReportCompleteness=results=>{assert.equal(results.length,2);return true;};
  await f.context.generateBatchPDF([f.student,partial,blocked],{},3,{name:'Class 1'},{});
  assert.deepEqual(f.deductions,[2]);
  assert.equal(f.downloads.length,1);
  const allBlocked=fixture();
  allBlocked.context.reportReadinessFor=()=>({status:'no-scores',missing:[]});
  await allBlocked.context.generateBatchPDF([blocked],{},1,{name:'Class 1'},{});
  assert.deepEqual(allBlocked.deductions,[]);
  assert.deepEqual(allBlocked.downloads,[]);
});
for (const option of ['failDraw', 'failOutput']) test(`${option} does not deduct or download`, async () => {
  const f = fixture({ [option]: true });
  await assert.rejects(f.context.generateSinglePDF(f.student));
  await assert.rejects(f.context.generateBatchPDF([f.student], {}, 1, {}, {}));
  assert.deepEqual(f.deductions, []);
  assert.deepEqual(f.downloads, []);
});
test('insufficient balance blocks generation; overlapping clicks only deduct once', async () => {
  const empty = fixture({ enough: false });
  await empty.context.generateSinglePDF(empty.student);
  await empty.context.generateBatchPDF([empty.student], {}, 1, {}, {});
  assert.deepEqual(empty.deductions, []);
  assert.deepEqual(empty.downloads, []);
  const f = fixture();
  await Promise.all([f.context.generateSinglePDF(f.student), f.context.generateSinglePDF(f.student)]);
  assert.deepEqual(f.deductions, [1]);
});
test('transient deduction retries reuse the request ID and update only the test balance', async () => {
  const account = { balance: 7, testBalance: 10 }, requests = [];
  const context = vm.createContext({
    isBillingTestMode:()=>true,crypto: { randomUUID: () => 'same-generation-id' }, reportBillingIsFree: () => false,
    requireSchoolAccountForPaidFeature: () => true, firebase: { functions: true },
    currentSchoolId: 'school', currentUid: 'head',
    billingFunctions: () => ({ httpsCallable: () => async data => {
      requests.push(data);
      if (requests.length === 1) throw Object.assign(Error('timeout'), { code: 'functions/deadline-exceeded' });
      return { data: { mode: 'test', balance: 9 } };
    } }), DB: { get: () => account, set: (_, data) => Object.assign(account, data) },
    KEYS: { billing: 'billing' }, renderReportCreditStatus() {}, auditAction() {}
  });
  vm.runInContext(app.slice(app.indexOf('async function consumeReportCredits('), app.indexOf('async function buyReportCredits(')), context);
  await context.consumeReportCredits(1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].requestId, requests[1].requestId);
  assert.equal(account.testBalance, 9);
  assert.equal(account.balance, 7);
});

test('guest generation stops after ten reports without using school credits', async () => {
  const f = fixture({theme:'bw'});
  let used = 0;
  Object.assign(f.context, {
    isActiveGuest:()=>true, bwFreeRemaining:()=>Math.max(0,10-used),
    BW_FREE_REPORT_LIMIT:10,GUEST_BW_USAGE_KEY:'guest-bw',
    localStorage:{setItem:(_,value)=>{used=Number(value);}},renderReportCreditStatus:()=>{}
  });
  for(let i=0;i<11;i++) await f.context.generateSinglePDF(f.student);
  assert.equal(used,10);
  assert.equal(f.downloads.length,10);
  assert.equal(f.requests.length,0);
});

test('single and batch report renderers receive ledger balances instead of stale manual fees',async()=>{
 const f=fixture(),values=[];f.context.drawReportPage=(doc,result,settings,positions,num,classInfo,remarks)=>values.push(remarks.feesDue);
 await f.context.generateSinglePDF(f.student,{},1,{}, {feesDue:'0.00'});
 await f.context.generateBatchPDF([f.student],{},1,{}, {one:{feesDue:'999'}});
 assert.deepEqual(values,['123.45','123.45']);
});
test('unavailable confirmed fee balances block printing before any credit deduction',async()=>{
 const f=fixture();f.context.loadReportFeeBalances=async()=>{throw Error('Fee service unavailable');};
 await assert.rejects(f.context.generateSinglePDF(f.student),/Fee service unavailable/);
 await assert.rejects(f.context.generateBatchPDF([f.student],{},1,{},{}),/Fee service unavailable/);
 assert.deepEqual(f.deductions,[]);assert.deepEqual(f.downloads,[]);
});

test('subject-only report actions stop before drawing or deducting school credits',async()=>{
 const f=fixture();f.context.requireParentReportAccess=async()=>false;
 await f.context.generateSinglePDF(f.student);await f.context.generateBatchPDF([f.student],{},1,{},{});
 assert.deepEqual(f.deductions,[]);assert.deepEqual(f.downloads,[]);
});
test('declining incomplete reports stops single and batch before school credits are deducted',async()=>{
 const f=fixture();f.context.confirmParentReportCompleteness=()=>false;
 await f.context.generateSinglePDF(f.student);await f.context.generateBatchPDF([f.student],{},1,{},{});
 assert.deepEqual(f.deductions,[]);assert.deepEqual(f.downloads,[]);
});

test('batch prepares shared assets and confirmed balances once and reports progress',async()=>{
 const f=fixture();let shared=0,balances=0,progress=[];f.context.prepareSharedReportAssets=async()=>{shared++;return {logo:'shared'};};f.context.loadReportFeeBalances=async()=>{balances++;return {balances:{one:0}};};f.context.prepareReportAssets=async(r,s,c,assets)=>{assert.equal(assets.logo,'shared');return assets;};f.context.runReportAction=function(){};f.context.runReportAction.button={isConnected:true,set textContent(value){progress.push(value);}};
 await f.context.generateBatchPDF([f.student,f.student,f.student],{},3,{id:'c',name:'JHS 1'},{});
 assert.equal(shared,1);assert.equal(balances,1);assert.ok(progress.includes('Preparing report 3 of 3…'));assert.ok(progress.includes('Rendering report 3 of 3…'));assert.equal(f.downloads.length,1);
});
test('batch shows stage timings and the number of reused pupil photos',async()=>{
 const f=fixture(),status={textContent:''};let ticks=0;
 f.context.document.getElementById=id=>id==='reportBatchTiming'?status:null;
 f.context.performance={now:()=>ticks++*100};
 f.context.optimizeReportImage=function(){};
 f.context.optimizeReportImage.cache={photoHits:2};
 f.context.prepareReportAssets=async()=>{f.context.optimizeReportImage.cache.photoHits++;return {};};
 await f.context.generateBatchPDF([f.student,f.student],{},2,{id:'c',name:'JHS 1'},{});
 assert.match(status.textContent,/2 reports ready in .* shared data .* photos .* \(2 reused\) .* pages .* PDF and credit confirmation/);
 assert.equal(f.downloads.length,1);
});
test('session change during report preparation blocks download and credit deduction',async()=>{
 const f=fixture();f.context.isCurrentSession=()=>false;
 await assert.rejects(f.context.generateSinglePDF(f.student),/session changed/);await assert.rejects(f.context.generateBatchPDF([f.student],{},1,{},{}),/session changed/);assert.deepEqual(f.deductions,[]);assert.deepEqual(f.downloads,[]);
});
