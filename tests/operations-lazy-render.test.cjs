const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const source=fs.readFileSync('school-operations.js','utf8');
const renderSource=source.slice(source.indexOf('function operationsRender(data,s,host,cached)'),source.indexOf('function operationsRecordDetails'));

test('Stores builds only the selected table and changes sections without losing search',()=>{
  const storage=new Map();
  const host={innerHTML:'',search:{value:''},querySelector(selector){
    if(selector==='[data-ops-search]')return this.search||null;
    if(selector==='[data-ops-clear-search]')return {};
    if(selector.startsWith('[data-ops-tab='))return {focus(){}};
    return null;
  },querySelectorAll(selector){
    if(selector==='[data-ops-tab]')return this.tabs||[];
    return [];
  }};
  const context={performance:{now:()=>1},document:{activeElement:null},escapeHtml:value=>String(value),
    operationsQty:value=>String(value/1000),operationsCash:value=>String(value/100),
    rowActionIcon:(kind,_class,_attr,action)=>`<button data-ops-action="${action}">${kind}</button>`,
    operationsQueueRead:()=>[],operationsRenderDrafts:()=>{},operationsApplySearch:()=>{},
    operationsActive:()=>true,recordScreenRender:()=>{},localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)}};
  vm.createContext(context);
  vm.runInContext(renderSource,context);
  const data={items:[{id:'i1',code:'SC-1',name:'Chalk',active:true,category:'Teaching',quantityMilli:5000,minimumMilli:1000,unit:'box',unitCost:100}],requests:[{id:'r1',itemName:'Chalk',quantityMilli:1000,unit:'box',purpose:'Class',requestedBy:'Teacher',createdAt:'2026-12-01',status:'pending'}],assets:[],liabilities:[],history:[]};
  const session={head:true,school:'school',uid:'user'};
  const tab={dataset:{opsTab:'requests'}};
  host.tabs=[tab];
  context.operationsRender(data,session,host,false);
  assert.match(host.innerHTML,/SC-1/);
  assert.doesNotMatch(host.innerHTML,/Teacher/);
  assert.equal((host.innerHTML.match(/<table /g)||[]).length,1);
  host.search={value:'Chalk'};
  tab.onclick();
  assert.match(host.innerHTML,/Teacher/);
  assert.doesNotMatch(host.innerHTML,/SC-1/);
  assert.match(host.innerHTML,/value="Chalk"/);
  assert.equal((host.innerHTML.match(/<table /g)||[]).length,1);
});
