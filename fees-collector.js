/* Limited production fee collection for a Head Teacher-approved staff account. */
async function renderFeeCollectorFees(host,options,generation,school,uid,session){
 const active=()=>generation===feeViewGeneration&&isCurrentSession(session,uid,school)&&canCollectSchoolFees();
 const queueKey='schoolhub_fee_queue_'+school+'_'+uid,cacheKey='schoolhub_fee_cache_'+school+'_'+uid;
 const previousSearch=host.querySelector('#feeCollectorSearch')?.value||'',previousPupil=host.dataset.collectorPupil||'';
 host.textContent='Loading fee collection…';
 try{
  const flushed=await feeFlush(queueKey,active);if(!active())return;
  let data,cached=false;
  try{data=await safetyCall('getSchoolFees',{});if(active())localStorage.setItem(cacheKey,JSON.stringify(data));}
  catch(error){data=feeReadCompatibleCache(cacheKey);cached=true;if(!data)throw error;}
  if(!active())return;
  const charges=(data.charges||[]).filter(row=>row.isTestData!==true),payments=(data.payments||[]).filter(row=>row.isTestData!==true),groups=new Map();
  for(const charge of charges){if(!groups.has(charge.studentId))groups.set(charge.studentId,[]);groups.get(charge.studentId).push(charge);}
  const pupils=[...groups].map(([id,list])=>({id,list,name:list[0].studentName||'Pupil',className:list[0].className||'',balance:list.reduce((sum,row)=>sum+feeChargeBalance(row),0)})).sort((a,b)=>a.name.localeCompare(b.name));
  const queue=feeQueueRead(queueKey),waiting=queue.some(item=>item.request?.action==='recordPayment'&&!item.error),rejected=queue.some(item=>item.request?.action==='recordPayment'&&item.error);
  host.innerHTML='<section class="fee-collector"><h3>Receive school fees</h3><p class="fee-note">Record production payments and view confirmed receipts. Fee changes and receipt voids remain with the Head Teacher.</p><div id="feeMessage" role="status"></div><label>Find a pupil<input id="feeCollectorSearch" type="search" placeholder="Search pupil or class"></label><p id="feeCollectorCount" class="fee-note"></p><div id="feeCollectorList" class="fee-collector-list"></div><div id="feeCollectorForm"></div></section>';
  host.dataset.feeContext=school+'|'+uid+'|'+session;
  const message=host.querySelector('#feeMessage'),search=host.querySelector('#feeCollectorSearch'),listHost=host.querySelector('#feeCollectorList'),form=host.querySelector('#feeCollectorForm');
  message.textContent=rejected?'A payment was not recorded. No receipt was issued. Review the rejected entry below.':waiting?'Payment saved on this device. Waiting for cloud confirmation; no receipt has been issued yet.':cached?'Showing the last confirmed fee data saved on this device.':'Choose a pupil to receive a payment.';
  if(data.migration?.legacyRemaining)message.textContent='The Head Teacher must finish migrating older fee records before fee collection can continue.';
  for(const item of queue.filter(entry=>entry.error)){
   const row=document.createElement('div'),detail=document.createElement('span'),dismiss=document.createElement('button');
   row.className='fee-collector-row';detail.textContent=(item.label||'Payment')+' · '+item.error;
   dismiss.type='button';dismiss.className='btn-secondary';dismiss.textContent='Dismiss and review again';
   dismiss.onclick=async()=>{await feeWithLock(queueKey,()=>localStorage.setItem(queueKey,JSON.stringify(feeQueueRead(queueKey).filter(entry=>entry.request.requestId!==item.request.requestId))));if(active())renderSchoolFees({silent:true});};
   row.append(detail,dismiss);message.after(row);
  }
  search.value=previousSearch;
  function drawList(){
   const term=search.value.trim().toLowerCase(),matches=pupils.filter(row=>(row.name+' '+row.className).toLowerCase().includes(term));
   host.querySelector('#feeCollectorCount').textContent=matches.length+' pupil(s) found'+(matches.length>50?' · showing first 50':'');
   listHost.replaceChildren();
   for(const pupil of matches.slice(0,50)){
    const row=document.createElement('div'),label=document.createElement('span'),button=document.createElement('button');
    row.className='fee-collector-row';label.textContent=pupil.name+' · '+pupil.className+' · Balance '+feeCash(pupil.balance);
    button.type='button';button.className='btn-secondary';button.textContent='Receive payment';button.onclick=()=>showPupil(pupil.id);
    row.append(label,button);listHost.append(row);
   }
  }
  function showPupil(id){
   const pupil=pupils.find(row=>row.id===id);if(!pupil)return;
   host.dataset.collectorPupil=id;
   const open=feePaymentCharges(pupil.list,false),history=payments.filter(row=>row.studentId===id).sort((a,b)=>String(b.receivedAt||'').localeCompare(String(a.receivedAt||'')));
   const heading=document.createElement('h4');heading.textContent=pupil.name+' · '+pupil.className;
   const balance=document.createElement('p');balance.textContent='Outstanding balance: '+feeCash(pupil.balance);
   form.replaceChildren(heading,balance);
   if(open.length&&!data.migration?.legacyRemaining){
    const fields=document.createElement('div');fields.className='fee-form-grid';
    fields.innerHTML='<label>Amount received (GH₵)<input data-amount type="number" min="0.01" step="0.01"></label><label>Payment method<select data-method><option>Cash</option><option>Mobile Money</option><option>Bank Transfer</option></select></label><label>Payer name<input data-payer maxlength="200"></label><label>Transaction reference, optional<input data-reference maxlength="200"></label>';
    const note=document.createElement('p');note.className='fee-note';note.textContent='The payment goes to the oldest unpaid fee items first.';
    const pay=document.createElement('button');pay.type='button';pay.className='btn-primary';pay.textContent='Review payment & receipt';
    form.append(fields,note,pay);
    pay.onclick=async()=>{
     if(pay.disabled||!active())return;pay.disabled=true;
     try{
      const request={action:'recordPayment',studentId:id,isTestData:false,amount:feeCents(fields.querySelector('[data-amount]').value),method:fields.querySelector('[data-method]').value,payer:fields.querySelector('[data-payer]').value,reference:fields.querySelector('[data-reference]').value.trim(),allocationMode:'oldest-first'};
      const allocations=feePaymentPreviewAllocations(pupil.list,request),duplicates=feePossibleDuplicates(payments,request);
      const reviewed=await feeReviewPayment(request,pupil.list[0],allocations,duplicates,pupil.balance);if(!reviewed||!active())return;
      reviewed.requestId=crypto.randomUUID();
      await feeWithLock(queueKey,()=>{const entries=feeQueueRead(queueKey);entries.push({request:reviewed,label:'Payment for '+pupil.name,queuedAt:Date.now()});localStorage.setItem(queueKey,JSON.stringify(entries));});
      message.textContent='Payment saved on this device. Waiting for cloud confirmation; no receipt has been issued yet.';
      if(typeof requestSchoolHubBackgroundSync==='function')requestSchoolHubBackgroundSync('fee-write');
      const results=await feeFlush(queueKey,active);if(!active())return;
      const confirmed=results[reviewed.requestId]?.payment;
      await renderSchoolFees({silent:true});if(isCurrentSession(session,uid,school)&&canCollectSchoolFees()&&confirmed?.receipt)feeOfferConfirmedReceipt(confirmed);
     }catch(error){if(active())message.textContent=error.message||String(error);}
     finally{if(active())pay.disabled=false;}
    };
   }
   const title=document.createElement('h4');title.textContent='Confirmed receipts';form.append(title);
   if(!history.length){const empty=document.createElement('p');empty.textContent='No confirmed receipts yet.';form.append(empty);}
   for(const payment of history.slice(0,20)){
    const row=document.createElement('div'),label=document.createElement('span'),button=document.createElement('button');
    row.className='fee-collector-row';label.textContent=(payment.receipt||'Receipt')+' · '+feeCash(payment.amount)+' · '+(payment.method||'')+(payment.voided?' · VOID':'');
    button.type='button';button.className='btn-secondary';button.textContent='View receipt';button.onclick=()=>showFeeReceipt(payment);
    row.append(label,button);form.append(row);
   }
  }
  search.oninput=drawList;drawList();
  if(previousPupil&&groups.has(previousPupil))showPupil(previousPupil);
  const confirmed=Object.values(flushed).reverse().find(result=>result?.payment?.receipt);
  if(confirmed&&!waiting)feeOfferConfirmedReceipt(confirmed.payment);
 }catch(error){if(active())host.textContent='Unable to load fee collection: '+(error.message||error);}
}
