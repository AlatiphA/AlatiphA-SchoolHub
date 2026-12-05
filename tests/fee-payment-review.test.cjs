const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync(require('node:path').join(__dirname,'..','fees.js'),'utf8');
const start=source.indexOf('function feeCash('),end=source.indexOf('function feePupilSummary(');
assert.ok(start>=0&&end>start);
const context=vm.createContext({});
vm.runInContext(source.slice(start,end),context);
const duplicate=(payments,candidate,now)=>vm.runInContext('feePossibleDuplicates',context)(payments,candidate,now);
const allocations=(charges,request)=>vm.runInContext('feePaymentPreviewAllocations',context)(charges,request);

test('payment preview matches the oldest fee allocation and rejects excessive amounts',()=>{
 const charges=[
  {id:'new',itemName:'Term 2',term:'Term 2',year:'2026/2027',baseAmount:20000,paid:0,createdAt:'2026-09-01'},
  {id:'old',itemName:'Term 1',term:'Term 1',year:'2026/2027',baseAmount:12000,paid:0,createdAt:'2026-01-01'}
 ];
 const request={amount:15000,isTestData:false,allocationMode:'oldest-first'};
 assert.deepEqual(Array.from(allocations(charges,request),row=>[row.id,row.allocated]),[['old',12000],['new',3000]]);
 assert.throws(()=>allocations(charges,{...request,amount:33000}),/outstanding balance/);
 assert.deepEqual(Array.from(allocations(charges,{...request,allocationMode:'manual',allocations:[{chargeId:'new',amount:15000}]}),row=>[row.id,row.allocated]),[['new',15000]]);
 assert.throws(()=>allocations(charges,{...request,allocationMode:'manual',allocations:[{chargeId:'new',amount:12000}]}),/add up/);
});

test('duplicate preview recognizes repeated references and same-day amounts, excluding voids and test data',()=>{
 const now=Date.parse('2026-12-05T12:00:00Z'),candidate={studentId:'p1',amount:5000,method:'Cash',reference:'abc 123',isTestData:false};
 const payments=[
  {id:'reference',studentId:'p2',amount:2000,method:'Bank Transfer',reference:'ABC-123',receivedAt:'2026-12-01T12:00:00Z'},
  {id:'same-day',studentId:'p1',amount:5000,method:'Cash',receivedAt:'2026-12-05T08:00:00Z'},
  {id:'old',studentId:'p1',amount:5000,method:'Cash',receivedAt:'2026-12-01T08:00:00Z'},
  {id:'voided',studentId:'p1',amount:5000,method:'Cash',receivedAt:'2026-12-05T08:00:00Z',voided:true},
  {id:'test',studentId:'p1',amount:5000,method:'Cash',receivedAt:'2026-12-05T08:00:00Z',isTestData:true}
 ];
 assert.deepEqual(Array.from(duplicate(payments,candidate,now),payment=>payment.id),['reference','same-day']);
});

test('receipt preview shows the payment details and makes confirmation explicit',async()=>{
 const nodes=new Map(),dialog={innerHTML:'',removed:false,querySelector(selector){if(!nodes.has(selector))nodes.set(selector,{value:'',focus(){}});return nodes.get(selector);},addEventListener(){},showModal(){},close(){},remove(){this.removed=true;}};
 context.document={createElement:()=>dialog,body:{append(){}}};
 context.DB={get:()=>({schoolName:'Test School'})};context.KEYS={settings:'settings'};
 context.escapeHtml=value=>String(value).replace(/&/g,'&amp;').replace(/</g,'&lt;');
 const request={amount:5000,method:'Mobile Money',reference:'TXN-123',payer:'Parent',isTestData:false};
 const pupil={studentName:'Ama',className:'Class 1'};
 const review=vm.runInContext('feeReviewPayment',context)(request,pupil,[{itemName:'Tuition',term:'Term 1',year:'2026/2027',allocated:5000}],[],12000);
 for(const text of ['Test School','RECEIPT PREVIEW','Ama','Class 1','GH₵ 50.00','Mobile Money','TXN-123','Tuition','GH₵ 70.00','Confirm and record payment'])assert.ok(dialog.innerHTML.includes(text),text);
 assert.ok(!dialog.removed);
 dialog.querySelector('[data-fee-cancel]').onclick();
 assert.equal(await review,null);
 assert.ok(dialog.removed);
});

test('receipt action appears only for a cloud-confirmed receipt number',()=>{
 const message={children:[],replaceChildren(...children){this.children=children;}};
 context.document={getElementById:id=>id==='feeMessage'?message:null,createElement:()=>({textContent:'',onclick:null})};
 let viewed=null;context.showFeeReceipt=payment=>{viewed=payment;};
 const offer=vm.runInContext('feeOfferConfirmedReceipt',context);
 offer({amount:5000});assert.equal(message.children.length,0);
 const payment={receipt:'FEE-000123',amount:5000};offer(payment);
 assert.equal(message.children[0].textContent,'Confirmed in cloud. Receipt FEE-000123 is ready.');
 assert.equal(message.children[1].textContent,'View receipt');
 message.children[1].onclick();assert.equal(viewed,payment);
});
