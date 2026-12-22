'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const app=fs.readFileSync('app-4.js','utf8');
const themeSource=app.slice(app.indexOf('const REPORT_THEMES='),app.indexOf('function getReportTheme('));
const drawSource=app.slice(app.indexOf('function drawReportPage('),app.indexOf('async function storageRefToDataUrl('));

test('every report theme keeps long learner details and eighteen subject rows on pages',()=>{
  const context={calculateTimesOpen:()=>40,reportPupilAttendance:()=>35,getStaffSignatures:()=>({}),
    reportCompletenessNotes:()=>[],gradingWeights:()=>({class:50,exam:50}),ordinal:n=>String(n),WAEC_STYLE_BANDS:[]};
  vm.createContext(context);
  vm.runInContext(themeSource,context);
  const themes=vm.runInContext('REPORT_THEMES',context);
  context.getReportTheme=settings=>themes[settings.reportTheme];
  vm.runInContext(drawSource,context);
  for(const themeId of Object.keys(themes)){
    let page=1,fontSize=7;
    const rendered=[];
    const doc=new Proxy({
      internal:{pageSize:{getWidth:()=>210,getHeight:()=>297}},
      setFontSize:size=>{fontSize=size;},getFontSize:()=>fontSize,
      getTextWidth:value=>String(value).length*fontSize*.16,
      splitTextToSize:(value,width)=>{const text=String(value),limit=Math.max(8,Math.floor(width/(fontSize*.16)));return text.match(new RegExp(`.{1,${limit}}`,'g'))||[''];},
      text:(value,_x,y)=>rendered.push({value:Array.isArray(value)?value.join(' '):String(value),y,page,fontSize}),
      addPage:()=>{page++;}
    },{get:(target,key)=>key in target?target[key]:()=>{}});
    const entries=Array.from({length:18},(_,index)=>({subject:{id:String(index),name:`Subject ${index+1} with a long descriptive name`},
      classScaled:24,examScaled:62,total:86,grade:1,remark:'Highly Proficient'}));
    const result={student:{id:'long',name:'A Very Long Learner Name That Needs Wrapping',admissionId:'ADMISSION-000001'},entries,totalSum:1548,aggregate:6};
    context.drawReportPage(doc,result,{schoolName:'A School With A Long Name That Needs Wrapping',currentTerm:'Term 1',currentYear:'2026/2027',reportLayout:'standard',reportTheme:themeId}, {},18,{name:'Junior High School Three With A Long Name'}, {comment:'Participates with confidence and should continue developing independent reading skills.'}, {});
    assert.ok(page>=2,`${themeId} should continue long tables on another page`);
    assert.ok(rendered.every(item=>item.y<=297),`${themeId} has text beyond a page`);
    for(let index=0;index<18;index++)assert.ok(rendered.some(item=>item.value.includes(`Subject ${index+1} with a long`)),`${themeId} omitted subject ${index+1}`);
    assert.ok(rendered.filter(item=>/^Subject \d+ with a long/.test(item.value)).every(item=>item.fontSize>=9.5),`${themeId} has undersized subject text`);
    assert.ok(rendered.some(item=>item.value.includes('independent reading skills')),`${themeId} omitted the full teacher comment`);
  }
});

test('long report notes continue before the footer instead of crossing a page boundary',()=>{
  const context={calculateTimesOpen:()=>40,reportPupilAttendance:()=>35,getStaffSignatures:()=>({}),
    reportCompletenessNotes:()=>Array.from({length:90},(_,index)=>`Missing assessment detail ${index+1}: review with the school.`),
    gradingWeights:()=>({class:50,exam:50}),ordinal:n=>String(n),WAEC_STYLE_BANDS:[]};
  vm.createContext(context);vm.runInContext(themeSource,context);
  const themes=vm.runInContext('REPORT_THEMES',context);
  context.getReportTheme=settings=>themes[settings.reportTheme];
  vm.runInContext(drawSource,context);
  let page=1,fontSize=7;const rendered=[];
  const doc=new Proxy({internal:{pageSize:{getWidth:()=>210,getHeight:()=>297}},
    setFontSize:size=>{fontSize=size;},getFontSize:()=>fontSize,
    getTextWidth:value=>String(value).length*fontSize*.16,
    splitTextToSize:(value,width)=>{const limit=Math.max(8,Math.floor(width/(fontSize*.16)));return String(value).match(new RegExp(`.{1,${limit}}`,'g'))||[''];},
    text:(value,_x,y)=>rendered.push({value:Array.isArray(value)?value.join(' '):String(value),y,page}),
    addPage:()=>{page++;}}, {get:(target,key)=>key in target?target[key]:()=>{}});
  const result={student:{id:'long',name:'Long learner'},entries:[],totalSum:0,aggregate:null};
  context.drawReportPage(doc,result,{schoolName:'School',currentTerm:'Term 1',currentYear:'2026/2027',reportLayout:'standard',reportTheme:'bw'}, {},18,{name:'Class'}, {}, {});
  assert.ok(page>=2);
  assert.equal(rendered.filter(item=>item.value.startsWith('Missing assessment detail')).length,90);
  assert.ok(rendered.filter(item=>item.value.startsWith('Missing assessment detail')).every(item=>item.y<=286), 'report note text should remain above the footer');
});

test('eight subjects and a complete report summary fit one A4 page in every theme',()=>{
  const context={calculateTimesOpen:()=>40,reportPupilAttendance:()=>35,getStaffSignatures:()=>({}),
    reportCompletenessNotes:()=>[],gradingWeights:()=>({class:50,exam:50}),ordinal:n=>String(n),WAEC_STYLE_BANDS:[]};
  vm.createContext(context);vm.runInContext(themeSource,context);
  const themes=vm.runInContext('REPORT_THEMES',context);
  context.getReportTheme=settings=>themes[settings.reportTheme];
  vm.runInContext(drawSource,context);
  for(const themeId of Object.keys(themes)){
    let page=1,fontSize=7;
    const doc=new Proxy({internal:{pageSize:{getWidth:()=>210,getHeight:()=>297}},
      setFontSize:size=>{fontSize=size;},getFontSize:()=>fontSize,
      getTextWidth:value=>String(value).length*fontSize*.16,
      splitTextToSize:(value,width)=>{const limit=Math.max(8,Math.floor(width/(fontSize*.16)));return String(value).match(new RegExp(`.{1,${limit}}`,'g'))||[''];},
      addPage:()=>{page++;}}, {get:(target,key)=>key in target?target[key]:()=>{}});
    const entries=Array.from({length:8},(_,index)=>({subject:{id:String(index),name:index===3?'Creative Arts and Design With a Long Subject Name':`Subject ${index+1}`},classScaled:25,examScaled:58,total:83,grade:1,remark:index===3?'Shows strong curiosity and thoughtful independent work':'Highly Proficient'}));
    context.drawReportPage(doc,{student:{id:'sample',name:'A Very Long Synthetic Learner Name For Layout Review'},entries,totalSum:664,aggregate:6},
      {schoolName:'Sample School',currentTerm:'Term 1',currentYear:'2026/2027',reportLayout:'standard',reportTheme:themeId}, {},35,{name:'Junior High School Three'},
      {comment:'Participates with confidence and should continue developing independent reading skills.'},{});
    assert.equal(page,1,`${themeId} should keep eight subjects and the summary on one page`);
  }
});
