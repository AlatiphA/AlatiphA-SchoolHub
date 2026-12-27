const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

function fixture(){
  const scripts=[];
  const window={};
  const document={baseURI:'https://school.test/',createElement:()=>({remove(){this.removed=true;}}),head:{appendChild(script){scripts.push(script);}}};
  vm.runInNewContext(fs.readFileSync('feature-libraries.js','utf8'),{window,document,URL,setTimeout,clearTimeout});
  return {window,scripts};
}

test('large libraries load on demand once and can retry after a failed download',async()=>{
  const f=fixture();
  assert.equal(f.scripts.length,0);
  const first=f.window.SchoolHubLibraries.loadXlsx(),second=f.window.SchoolHubLibraries.loadXlsx();
  assert.equal(first,second);
  assert.equal(f.scripts.length,1);
  assert.match(f.scripts[0].src,/xlsx\.full\.min\.js$/);
  f.scripts[0].onerror();
  await assert.rejects(first,/Could not load/);
  const retry=f.window.SchoolHubLibraries.loadXlsx();
  assert.equal(f.scripts.length,2);
  f.window.XLSX={};f.scripts[1].onload();
  await retry;
  await f.window.SchoolHubLibraries.loadXlsx();
  assert.equal(f.scripts.length,2);
});

test('report-card and attendance PDF tools request only the libraries they use',async()=>{
  const f=fixture();
  const report=f.window.SchoolHubLibraries.loadJspdf();
  assert.equal(f.scripts.length,1);
  assert.match(f.scripts[0].src,/jspdf\.umd\.min\.js$/);
  f.window.jspdf={jsPDF:class{}};f.scripts[0].onload();await report;
  const attendance=f.window.SchoolHubLibraries.loadPdf();
  assert.equal(f.scripts.length,2);
  assert.match(f.scripts[1].src,/html2canvas\.min\.js$/);
  f.window.html2canvas=()=>{};f.scripts[1].onload();await attendance;
});
