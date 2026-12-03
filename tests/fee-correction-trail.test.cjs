const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync('fees.js','utf8');
const start=source.indexOf('function feeReceiptCorrectionTrail(');
const end=source.indexOf('function showFeeReceipt(',start);
assert.ok(start>=0&&end>start);
const context={feeCash:amount=>'GH₵ '+(Number(amount||0)/100).toFixed(2)};
vm.createContext(context);
vm.runInContext(source.slice(start,end),context);

test('receipt trail shows linked corrections and void reason in date order',()=>{
 const payment={id:'payment-1',receipt:'FEE-1',amount:10000,method:'Cash',receivedAt:'2026-12-01T09:00:00Z',
  allocations:[{chargeId:'charge-1',feeItemId:'item-1'}],voided:true,voidedAt:'2026-12-03T09:00:00Z',voidReason:'Duplicate entry'};
 const events=[
  {action:'adjustCharge',chargeId:'charge-1',amount:-1000,reason:'Approved discount',at:'2026-12-02T09:00:00Z'},
  {action:'editFeeItem',itemId:'item-1',previousAmount:30000,amount:28000,reason:'Correct fee',at:'2026-11-30T09:00:00Z'},
  {action:'adjustCharge',chargeId:'other-charge',amount:5000,reason:'Other learner',at:'2026-12-02T10:00:00Z'}
 ];
 const trail=Array.from(context.feeReceiptCorrectionTrail(payment,events));
 assert.deepEqual(trail.map(row=>row.title),['Fee item revised','Original payment recorded','Discount / charge reduction','Receipt VOIDED']);
 assert.deepEqual(trail.filter(row=>row.reason).map(row=>row.reason),['Correct fee','Approved discount','Duplicate entry']);
 assert.equal(JSON.stringify(trail).includes('Other learner'),false);
});
