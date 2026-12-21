const {getDb}=require('../../src/database/db');
const {assertValidDate}=require('./validation');
const session=require('./sessionService');
const items=['Passport copy','Photograph','Application form','Identity document','Travel itinerary','Accommodation','Financial evidence','Insurance'];
const stages=['Documents Pending','Ready to Apply','Applied','Processing','Approved','Expired'];
function log(kind,id,stage,detail=''){
  const user=session.current();
  getDb().prepare('INSERT INTO travel_history(kind,record_id,stage,detail,actor) VALUES(?,?,?,?,?)')
    .run(kind,id,stage,detail,user?.fullName||user?.username||String(user?.id||'Office'));
}
function history(kind,id){
  return getDb().prepare('SELECT stage,detail,actor,happened_at FROM travel_history WHERE kind=? AND record_id=? ORDER BY id DESC').all(kind,id);
}
function checklist(v){
  return v.checklist ? JSON.parse(v.checklist) : items.map(label=>({label,state:'Missing',note:''}));
}
function tracking(id){
  const v=getDb().prepare('SELECT id,status,checklist,workflow_revision,created_at,expiry_date,visa_number,submission_date,approval_date,application_date,issue_date,application_number,rejection_reason FROM visa_applications WHERE id=?').get(id);
  if(!v)throw Error('Application not found.');
  return {...v,today:today(),checklist:checklist(v),history:history('Visa',id)};
}
function checkVisa(v,old){
  let previous='';
  for(const f of ['application_date','submission_date','approval_date','issue_date','expiry_date']){
    if(!v[f])continue;
    assertValidDate(v[f],f.replace('_',' '));
    if(previous && v[f]<previous)throw Error('Check the order of application, submission, approval, issue and expiry dates.');
    previous=v[f];
  }
  const status=v.status||stages[0];
  if(old && old.status===status){
    if(status==='Approved'&&((old.expiry_date&&!v.expiry_date)||(old.visa_number&&!String(v.visa_number||'').trim())))throw Error('Keep the visa number and expiry date for approval.');
    return;
  }
  if(status==='Rejected')throw Error('Use Reject visa and enter a reason.');
  if(old && ['Rejected','Expired'].includes(old.status))throw Error('Start a new application for a rejected or expired visa.');
  if(status==='Expired' && (old?.status!=='Approved'||!v.expiry_date||v.expiry_date>=today()))throw Error('Only an approved visa past its expiry date can be marked expired.');
  if(old && stages.indexOf(status)<stages.indexOf(old.status))throw Error('A completed stage cannot be reversed here.');
  if(stages.indexOf(status)>0 && status!=='Expired' && (!old||old.status==='Documents Pending') && checklist(v).some(x=>x.state==='Missing'))throw Error('Save as Documents Pending and complete the application checklist in Tracking first.');
  if(status==='Approved'&&(!v.expiry_date||!String(v.visa_number||'').trim()))throw Error('Enter the visa number and expiry date for approval.');
}
function saveTracking(id,p){
  const db=getDb();
  return db.transaction(()=>{
    const v=db.prepare('SELECT * FROM visa_applications WHERE id=? FOR UPDATE').get(id);
    if(!v||v.workflow_revision!==p.revision)throw Error('Application changed. Reopen Tracking.');
    if(['Rejected','Expired'].includes(v.status))throw Error('This application is closed.');
    if(!Array.isArray(p.checklist)||p.checklist.length<items.length||p.checklist.length>60)throw Error('Invalid document list.');
    const keys=new Set();
    const list=p.checklist.map((x,i)=>{
      const label=String(x.label||'').trim(),note=String(x.note||'').trim();
      if(!label||label.length>100||keys.has(label.toLowerCase())||(i<items.length&&label!==items[i]))throw Error('Use a different name for each document.');
      keys.add(label.toLowerCase());
      if(!['Missing','Received','Not required'].includes(x.state)||note.length>240)throw Error('Invalid document status or note.');
      return {label,state:x.state,note};
    });
    const next={...v,status:p.status,checklist:JSON.stringify(list)};
    if(!stages.includes(next.status))throw Error('Invalid visa stage.');
    if(next.status!==stages[0]&&list.some(x=>x.state==='Missing'))throw Error('Resolve the missing documents before continuing.');
    const fields=['application_date','submission_date','approval_date','issue_date','expiry_date','visa_number','application_number'];
    for(const f of fields)if(f in p)next[f]=String(p[f]||'').trim()||null;
    if(next.status!==v.status && stages.indexOf(next.status)!==stages.indexOf(v.status)+1)throw Error('Choose the next stage.');
    if(next.status!==v.status && next.status==='Applied')next.submission_date ||= today();
    if(next.status!==v.status && next.status==='Approved')next.approval_date ||= today();
    checkVisa(next,v);
    db.prepare('UPDATE visa_applications SET status=?,checklist=?,workflow_revision=workflow_revision+1,'+fields.map(f=>f+'=?').join(',')+' WHERE id=?')
      .run(next.status,next.checklist,...fields.map(f=>next[f]),id);
    log('Visa',id,next.status,list.filter(x=>x.state==='Received').length+' received · '+list.filter(x=>x.state==='Missing').length+' missing');
    require('./groupLinkService').refreshForVisa(v);
    return tracking(id);
  })();
}
function today(){return getDb().prepare("SELECT date('now') AS d").get().d;}
function stay(id,p){
  const db=getDb();
  return db.transaction(()=>{
    const h=db.prepare('SELECT * FROM hotels WHERE id=? FOR UPDATE').get(id);
    if(!h)throw Error('Stay not found.');
    if(h.booking_id && db.prepare("SELECT id FROM bookings WHERE id=? AND status='Cancelled'").get(h.booking_id))throw Error('The booking was cancelled.');
    const arrival=p.action==='in';
    if(arrival ? h.status!=='Confirmed'||h.arrived_at : p.action!=='out'||h.status!=='Checked In'||!h.arrived_at||h.departed_at)throw Error('Check the current stay status before continuing.');
    const at=db.prepare("SELECT datetime('now') AS t").get().t;
    const room=String(p.room||h.room_number||'').trim();
    if(arrival&&!room)throw Error('Enter a room number.');
    if(arrival)db.prepare("UPDATE hotels SET status='Checked In',room_number=?,arrived_at=? WHERE id=?").run(room,at,id);
    else db.prepare("UPDATE hotels SET status='Completed',departed_at=? WHERE id=?").run(at,id);
    log('Hotel',id,arrival?'Checked In':'Checked Out','Room '+(arrival?room:h.room_number));
    return {success:true};
  })();
}
function expiry({days=30,kind='All',state='All',search='',page=1,pageSize=25}={}){
  const db=getDb(),user=session.current(),sources=[],can=m=>!!user.permissions[m]?.view;
  if(!Number.isInteger(days)||days<1||days>3650)throw Error('Invalid alert window.');
  if(can('visa'))sources.push(`SELECT 'Visa' AS kind, v.id, COALESCE(t.full_name,c.full_name) AS person,v.country AS label,v.expiry_date AS expiry
    FROM visa_applications v JOIN customers c ON c.id=v.customer_id LEFT JOIN travellers t ON t.id=v.traveller_id WHERE v.status IN ('Approved','Expired')`);
  if(can('documents')){
    sources.push(`SELECT 'File' AS kind,d.id,COALESCE(t.full_name,c.full_name) AS person,d.document_type||' · '||d.file_name AS label,d.expiry_date AS expiry
      FROM documents d LEFT JOIN customers c ON c.id=d.customer_id LEFT JOIN travellers t ON t.id=d.traveller_id`);
    sources.push(`SELECT 'Document' AS kind,d.id,COALESCE(t.full_name,c.full_name) AS person,d.doc_type AS label,d.expiry_date AS expiry
      FROM person_documents d JOIN customers c ON c.id=d.customer_id LEFT JOIN travellers t ON t.id=d.traveller_id WHERE d.status<>'Rejected'`);
  }
  const asOf=today(),limit=new Date(asOf+'T00:00:00Z');
  limit.setUTCDate(limit.getUTCDate()+days);
  if(can('customers')){
    const norm=require('./passportRules').NORM_SQL;
    sources.push(`SELECT 'Passport' AS kind,t.id,t.full_name AS person,'Traveller' AS label,t.passport_expiry_date AS expiry FROM travellers t`);
    sources.push(`SELECT 'Passport' AS kind,c.id,c.full_name AS person,'Customer' AS label,c.passport_expiry_date AS expiry FROM customers c
      WHERE NOT EXISTS (SELECT 1 FROM travellers t WHERE t.customer_id=c.id AND COALESCE(t.passport_expiry_date,'')<>''
      AND (LOWER(COALESCE(t.relationship,''))='self' OR (${norm('t.passport_number')}<>'' AND ${norm('t.passport_number')}=${norm('c.passport_number')})))`);
  }
  if(!sources.length)throw Error('No expiry access.');
  if(!Number.isSafeInteger(page)||page<1||!Number.isInteger(pageSize)||pageSize<1||pageSize>200)throw Error('Invalid expiry page.');
  const from=' FROM ('+sources.join(' UNION ALL ')+") x WHERE expiry IS NOT NULL AND expiry<>'' AND expiry<=@until"
    +(kind==='All'?'':' AND kind=@kind')+(search.trim()?' AND (LOWER(person) LIKE @q OR LOWER(label) LIKE @q OR LOWER(kind) LIKE @q)':'');
  const params={until:limit.toISOString().slice(0,10),kind,q:'%'+search.trim().toLowerCase()+'%',today:asOf,lim:pageSize,off:(page-1)*pageSize};
  const counts=db.prepare("SELECT COUNT(*) AS n, COUNT(CASE WHEN expiry<@today THEN 1 END) AS expired"+from).get(params);
  const expired=Number(counts.expired),upcoming=counts.n-expired;
  const filter=state==='All'?'':state==='Expired'?' AND expiry<@today':' AND expiry>=@today';
  const rows=db.prepare('SELECT *'+from+filter+' ORDER BY expiry,person,kind,id,label LIMIT @lim OFFSET @off').all(params);
  return {asOf,expired,upcoming,total:state==='All'?expired+upcoming:state==='Expired'?expired:upcoming,rows};
}
function setExpiry(id,value){
  if(value&&!/^\d{4}-\d{2}-\d{2}$/.test(value))throw Error('Enter a valid expiry date.');
  assertValidDate(value,'Expiry date');
  if(!getDb().prepare('UPDATE documents SET expiry_date=? WHERE id=?').run(value||null,id).changes)throw Error('Document not found.');
  return {success:true};
}
module.exports={log,history,tracking,saveTracking,checkVisa,stay,expiry,setExpiry,today};
