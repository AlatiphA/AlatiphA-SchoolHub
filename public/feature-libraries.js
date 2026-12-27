// Load large, locally hosted export libraries only when their feature is used.
// The service worker still precaches every file for offline use.
(function(root){
  'use strict';
  const pending=new Map();
  const files={
    xlsx:['vendor/cdn/xlsx/0.18.5/xlsx.full.min.js',()=>!!root.XLSX],
    jspdf:['vendor/cdn/jspdf/2.5.1/jspdf.umd.min.js',()=>!!root.jspdf?.jsPDF],
    html2canvas:['vendor/cdn/html2canvas/1.4.1/html2canvas.min.js',()=>typeof root.html2canvas==='function']
  };
  function load(name){
    const [file,ready]=files[name]||[];
    if(!file)return Promise.reject(new Error('Unknown SchoolHub library.'));
    if(ready())return Promise.resolve();
    if(pending.has(name))return pending.get(name);
    const task=new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      let settled=false;
      const finish=error=>{
        if(settled)return;
        settled=true;clearTimeout(timer);
        script.onload=null;script.onerror=null;
        if(error){script.remove();reject(error);}else resolve();
      };
      const timer=setTimeout(()=>finish(new Error('Library loading timed out. Reopen SchoolHub and retry.')),45000);
      script.src=new URL(file,document.baseURI).href;
      script.async=true;
      script.onload=()=>finish(ready()?null:new Error('The library did not initialize. Reopen SchoolHub and retry.'));
      script.onerror=()=>finish(new Error('Could not load the library. Check your connection or offline readiness and retry.'));
      document.head.appendChild(script);
    });
    pending.set(name,task);
    task.catch(()=>pending.delete(name));
    return task;
  }
  root.SchoolHubLibraries={loadXlsx:()=>load('xlsx'),loadJspdf:()=>load('jspdf'),loadPdf:()=>Promise.all([load('jspdf'),load('html2canvas')])};
})(window);
