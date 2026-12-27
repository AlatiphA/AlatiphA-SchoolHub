const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

const app=fs.readFileSync('app-4.js','utf8');
const helper=app.slice(app.indexOf('function printAttendanceHost('),app.indexOf('function printAttendanceReport('));

test('staff print uses the main-page printer without the legacy iframe handler',()=>{
  assert.match(app,/getElementById\('printStaffBtn'\)\.addEventListener\('click', printStaffDetailsTableOnly\)/);
  assert.doesNotMatch(app,/contentWindow\.print\(|staffPrintFrame|function printStaffDetails\(/);
});

test('attendance print keeps its host until completion and clears a previous print',()=>{
  const classes=new Set(),listeners=new Map(),timers=[];
  const context={
    document:{body:{classList:{add:value=>classes.add(value),remove:value=>classes.delete(value)}}},
    window:{addEventListener:(name,callback)=>listeners.set(name,callback),removeEventListener:name=>listeners.delete(name),print(){this.printCount=(this.printCount||0)+1}},
    setTimeout:(callback,ms)=>{timers.push({callback,ms});return timers.length;},clearTimeout:()=>{},alert:()=>{}
  };
  vm.createContext(context);vm.runInContext(helper,context);
  const first={remove(){this.removed=true;}},second={remove(){this.removed=true;}};
  context.printAttendanceHost(first);
  assert.equal(context.window.printCount,1);
  assert.equal(classes.has('attendance-print-mode'),true);
  assert.equal(timers[0].ms,600000);
  context.printAttendanceHost(second);
  assert.equal(first.removed,true);
  assert.equal(second.removed,undefined);
  assert.equal(context.window.printCount,2);
  listeners.get('afterprint')();
  assert.equal(second.removed,true);
  assert.equal(classes.has('attendance-print-mode'),false);
  assert.equal(context.printAttendanceHost.activeCleanup,null);
});

test('attendance print failure restores the main page',()=>{
  const classes=new Set();let error='';
  const context={
    document:{body:{classList:{add:value=>classes.add(value),remove:value=>classes.delete(value)}}},
    window:{addEventListener(){},removeEventListener(){},print(){throw Error('blocked');}},
    setTimeout:()=>1,clearTimeout(){},alert:value=>{error=value;}
  };
  vm.createContext(context);vm.runInContext(helper,context);
  const host={remove(){this.removed=true;}};
  context.printAttendanceHost(host,'Print unavailable');
  assert.equal(host.removed,true);
  assert.equal(classes.has('attendance-print-mode'),false);
  assert.equal(error,'Print unavailable');
});

test('Samsung early afterprint keeps the attendance report until fallback',()=>{
  const classes=new Set(),listeners=new Map(),timers=[];
  const context={navigator:{userAgent:'SamsungBrowser/26.0'},
    document:{body:{classList:{add:value=>classes.add(value),remove:value=>classes.delete(value)}}},
    window:{addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name),print(){listeners.get('afterprint')?.();}},
    setTimeout:(fn,ms)=>{timers.push({fn,ms});return timers.length;},clearTimeout(){},alert(){throw Error('Print failed');}
  };
  vm.createContext(context);vm.runInContext(helper,context);
  const host={remove(){this.removed=true;}};
  context.printAttendanceHost(host);
  assert.equal(listeners.has('afterprint'),false);
  assert.equal(classes.has('attendance-print-mode'),true);
  assert.equal(host.removed,undefined);
  timers[0].fn();
  assert.equal(host.removed,true);
  assert.equal(classes.has('attendance-print-mode'),false);
});

test('parent statement selection resets before another print and after completion',()=>{
  const source=fs.readFileSync('parent-portal.js','utf8');
  const helper=source.slice(source.indexOf('let clearParentStatementPrint = null;'),source.indexOf('async function refreshParentPortalManager()'));
  const listeners=new Map(),bodyClasses=new Set(),timers=[];
  const card=()=>{const values=new Set();return {values,classList:{add:value=>values.add(value),remove:value=>values.delete(value)}};};
  const first=card(),second=card();
  const context={
    document:{body:{classList:{add:value=>bodyClasses.add(value),remove:value=>bodyClasses.delete(value)}},querySelectorAll:()=>[first,second].filter(item=>item.values.has('parent-print-target'))},
    window:{addEventListener:(name,callback)=>listeners.set(name,callback),removeEventListener:name=>listeners.delete(name),print(){this.printCount=(this.printCount||0)+1}},
    setTimeout:(callback,ms)=>{timers.push({callback,ms});return timers.length;},clearTimeout(){},alert(){}
  };
  vm.createContext(context);vm.runInContext(helper,context);
  context.printParentStatement({closest:()=>first});
  assert.equal(first.values.has('parent-print-target'),true);
  assert.equal(timers[0].ms,600000);
  context.printParentStatement({closest:()=>second});
  assert.equal(first.values.has('parent-print-target'),false);
  assert.equal(second.values.has('parent-print-target'),true);
  assert.equal(context.window.printCount,2);
  listeners.get('afterprint')();
  assert.equal(second.values.has('parent-print-target'),false);
  assert.equal(bodyClasses.has('parent-print-statement'),false);
  assert.match(source,/getElementById\('parentPrint'\)\.addEventListener\('click', \(\) => \{ clearParentStatementPrint\?\.\(\); window\.print\(\); \}\)/);
});

test('Samsung early afterprint keeps the selected parent statement until fallback',()=>{
  const source=fs.readFileSync('parent-portal.js','utf8');
  const helper=source.slice(source.indexOf('let clearParentStatementPrint = null;'),source.indexOf('async function refreshParentPortalManager()'));
  const listeners=new Map(),classes=new Set(),cardClasses=new Set(),timers=[];
  const card={classList:{add:value=>cardClasses.add(value),remove:value=>cardClasses.delete(value)}};
  const context={navigator:{userAgent:'SamsungBrowser/26.0'},
    document:{body:{classList:{add:value=>classes.add(value),remove:value=>classes.delete(value)}},querySelectorAll:()=>[]},
    window:{addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name),print(){listeners.get('afterprint')?.();}},
    setTimeout:(fn,ms)=>{timers.push({fn,ms});return timers.length;},clearTimeout(){},alert(){throw Error('Print failed');}
  };
  vm.createContext(context);vm.runInContext(helper,context);
  context.printParentStatement({closest:()=>card});
  assert.equal(listeners.has('afterprint'),false);
  assert.equal(classes.has('parent-print-statement'),true);
  assert.equal(cardClasses.has('parent-print-target'),true);
  timers[0].fn();
  assert.equal(cardClasses.has('parent-print-target'),false);
  assert.equal(classes.has('parent-print-statement'),false);
});
