const {getDb}=require('../../src/database/db');
const {round2:r}=require('./money');
const {assertOpen}=require('./periodLockService');
const session=require('./sessionService');
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const amount=(v,name='Amount')=>{
 if(v==null||v==='')return 0;
 check(['number','string'].includes(typeof v)&&/^\d{1,11}(\.\d{1,2})?$/.test(String(v)),name+' must be non-negative with up to two decimal places.');
 return Number(v);
};
const today=()=>new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Karachi'});
const keys=['basic','allowance','days','dailyHours','otRate','rate','unpaid','hours','bonus','incentive','tax','other','advance','loan'];
function terms(input={},profile=false){
 const x={};
 for(const k of profile?keys.slice(0,6):keys)x[k]=amount(input[k],k);
 check(x.days>0&&x.days<=31&&x.dailyHours>0&&x.dailyHours<=24,'Set working days (up to 31) and hours per day (up to 24).');
 check(x.rate<=100&&x.otRate<=10000000,'Check the incentive percentage and overtime rate.');
 x.note=String(input.note||'').trim().slice(0,350);
 return x;
}
function calculate(input,netSales){
 const x=terms(input);
 check(x.unpaid<=x.days&&x.hours<=744,'Check unpaid days and overtime hours.');
 const loss=r(x.basic*x.unpaid/x.days),ot=r(x.hours*x.otRate),commission=r(Math.max(0,netSales)*x.rate/100);
 const gross=r(x.basic+x.allowance+x.bonus+x.incentive+commission+ot);
 const wages=r(gross-loss),held=r(x.tax+x.other),net=r(wages-held-x.advance-x.loan);
 check(wages>0&&net>=0&&gross<1e12,'Check earnings and deductions. Net salary cannot be negative.');
 return {...x,netSales,loss,ot,commission,gross,wages,held,net};
}
function sales(db,period){
 const rows=db.prepare(`WITH credits AS (
 SELECT invoice_id,SUM(GREATEST(amount-COALESCE(tax_amount,0),0)) AS credit FROM credit_notes
 WHERE party_type='customer' AND note_type='Credit' AND status='Active' AND substr(note_date,1,7)=? GROUP BY invoice_id)
 SELECT i.id,i.invoice_number,i.invoice_date,i.status,c.full_name AS customer,b.booking_code,b.booking_type,
 o.staff,CASE WHEN substr(i.invoice_date,1,7)=? THEN GREATEST(i.total-COALESCE(i.tax,0),0) ELSE 0 END AS sold,
 COALESCE(n.credit,0) AS credits,GREATEST(0,i.paid_amount-COALESCE((SELECT SUM(cn.amount) FROM credit_notes cn WHERE cn.invoice_id=i.id AND cn.party_type='customer' AND cn.status='Active' AND cn.note_type='Credit'),0)) AS paid,i.remaining_amount AS due
 FROM invoices i LEFT JOIN credits n ON n.invoice_id=i.id LEFT JOIN sales_owners o ON o.invoice_id=i.id
 LEFT JOIN bookings b ON b.id=i.booking_id LEFT JOIN customers c ON c.id=i.customer_id
 WHERE (substr(i.invoice_date,1,7)=? OR n.invoice_id IS NOT NULL) ORDER BY i.id DESC`).all(period,period,period);
 const scores={};
 for(const row of rows){
  const z=scores[row.staff||'unassigned']??={sold:0,credits:0,net:0,count:0,cancelled:0,paid:0,due:0};
  row.net=0;
  if(row.status==='Cancelled'){z.cancelled++;continue}
  if(row.invoice_date.slice(0,7)===period){z.count++;z.paid=r(z.paid+row.paid);z.due=r(z.due+row.due)}
  row.net=r(row.sold-row.credits);
  z.sold=r(z.sold+row.sold);z.credits=r(z.credits+row.credits);z.net=r(z.net+row.net);
 }
 return {rows,scores};
}
function view(db,period){
 const staff=db.prepare(`SELECT u.id::text AS staff,u.full_name AS name,u.username,u.is_active AS active,pr.terms,t.target
 FROM public.users u LEFT JOIN pay_profiles pr ON pr.staff=u.id::text
 LEFT JOIN sales_targets t ON t.staff=u.id::text AND t.period=?
 WHERE u.removed_at IS NULL OR EXISTS(SELECT 1 FROM pay_events ev WHERE ev.staff=u.id::text)
 OR EXISTS(SELECT 1 FROM pay_runs prun WHERE prun.staff=u.id::text) OR EXISTS(SELECT 1 FROM sales_owners so WHERE so.staff=u.id::text)
 ORDER BY u.full_name,u.username`).all(period);
 const attendance=db.prepare(`WITH marks AS (
 SELECT user_id,to_char(at AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') AS day FROM public.attendance_events WHERE type='login' AND to_char(at AT TIME ZONE 'Asia/Karachi','YYYY-MM')=?
 UNION SELECT user_id,day::text FROM public.attendance_corrections WHERE status='approved' AND substr(day::text,1,7)=?
 UNION SELECT user_id,to_char(start_at AT TIME ZONE 'Asia/Karachi','YYYY-MM-DD') FROM public.work_segments WHERE state='active' AND to_char(start_at AT TIME ZONE 'Asia/Karachi','YYYY-MM')=?)
 SELECT user_id::text AS staff,count(*) AS observed FROM marks GROUP BY user_id`).all(period,period,period);
 const balances=db.prepare('SELECT staff,sum(advance) AS advance,sum(loan) AS loan,sum(held) AS held,sum(payable) AS due FROM pay_events GROUP BY staff').all();
 const runs=db.prepare(`SELECT s.*,coalesce(sum(e.payable),0) AS balance FROM pay_runs s LEFT JOIN pay_events e ON e.run_id=s.id
 GROUP BY s.id ORDER BY s.period DESC,s.id DESC`).all();
 const events=db.prepare(`SELECT e.*,v.id AS voided FROM pay_events e LEFT JOIN pay_events v ON v.reversed_id=e.id ORDER BY e.id DESC`).all();
 const accounts=['Bank','Cash'].flatMap(type=>require('./accountService').list(type).map(a=>({type,id:a.id,name:a.account_name,balance:a.current_balance})));
 return {period,currency:require('./currencyService').getCurrency(db),staff:staff.map(x=>({...x,observed:attendance.find(v=>v.staff===x.staff)?.observed||0,balance:balances.find(v=>v.staff===x.staff)||{}})),runs,events,accounts,...sales(db,period),today:today()};
}
function dayOf(day){
 check(typeof day==='string'&&/^\d{4}-\d\d-\d\d$/.test(day)&&Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day&&day<=today(),'Choose a valid posting date up to today.');
 assertOpen(day,'Payroll');return day;
}
function event(db,e){
 const day=dayOf(e.day);
 const ref=String(e.reference||'').trim();
 check(ref.length>=2&&ref.length<=110,'Enter a unique payment reference or receipt number (2–110 characters).');
 const cash=e.cash||0;
 if(cash){
  check(['Cash','Bank'].includes(e.type),'Choose a payment account.');
  const a=db.prepare('SELECT * FROM '+(e.type==='Cash'?'cash_accounts':'bank_accounts')+' WHERE id=? FOR UPDATE').get(e.account);
  check(a?.status==='Active','Choose an active account.');
  check(r(a.current_balance+cash)>=0,'Insufficient account balance.');
  if(!e.reverse)check(!db.prepare('SELECT id FROM pay_events WHERE lower(trim(reference))=lower(?) AND cash<>0 AND reversed_id IS NULL').get(ref),'Payment reference already used.');
 }
 const id=db.prepare(`INSERT INTO pay_events(staff,run_id,kind,day,wages,payable,held,advance,loan,cash,account_type,account_id,reference,actor,reversed_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(e.staff,e.run||null,e.kind,day,e.wages||0,e.payable||0,e.held||0,e.advance||0,e.loan||0,cash,cash?e.type:null,cash?e.account:null,ref,session.current().id,e.reverse||null).lastInsertRowid;
 if(cash)require('./accountService').postTransaction(db,{account_type:e.type,account_id:e.account,amount:Math.abs(cash),direction:cash>0?'In':'Out',transaction_type:'Payroll',reference_type:'payroll',reference_id:id,description:'Payroll PR-'+id,date:day});
 const invalid=db.prepare(`SELECT 1 FROM (SELECT sum(advance) OVER w AS a,sum(loan) OVER w AS l,sum(held) OVER w AS h,
 sum(payable) OVER (PARTITION BY run_id ORDER BY day,id) AS p FROM pay_events WHERE staff=? WINDOW w AS (ORDER BY day,id)) s
 WHERE a<0 OR l<0 OR h<0 OR p<0 LIMIT 1`).get(e.staff);
 check(!invalid,'The transaction would exceed a salary, deduction, loan or advance balance. Check earlier dates too.');
 return id;
}
function desk(p={}){
 const user=session.current();
 check(user?.isOwner,'Owner access required.');
 const db=getDb(),{action='view',staff,period}=p;
 check(typeof period==='string'&&/^20\d\d-(0[1-9]|1[0-2])$/.test(period),'Choose the payroll month.');
 if(action==='view')return view(db,period);
 return db.transaction(()=>{
  const u=db.prepare('SELECT id,full_name,is_active FROM public.users WHERE id::text=? FOR UPDATE').get(staff);
  check(u,'Select a staff member.');
  const run=db.prepare("SELECT * FROM pay_runs WHERE staff=? AND period=? AND state<>'Cancelled' FOR UPDATE").get(staff,period);
  const current=()=>check(run&&run.id===Number(p.id)&&run.version===Number(p.version),'That pay run changed. Refresh before continuing.');
  const net=()=>sales(db,period).scores[staff]?.net||0;
  const day=p.day;
  let id=run?.id||null,note='';
  if(action==='profile'){
    db.prepare('INSERT INTO pay_profiles(staff,terms) VALUES(?,?) ON CONFLICT(staff) DO UPDATE SET terms=excluded.terms').run(staff,JSON.stringify(terms(p.input,true)));
  }else if(action==='target'){
    db.prepare('INSERT INTO sales_targets(staff,period,target) VALUES(?,?,?) ON CONFLICT(staff,period) DO UPDATE SET target=excluded.target').run(staff,period,amount(p.target));
  }else if(action==='assign'){
    const inv=db.prepare('SELECT * FROM invoices WHERE id=? FOR UPDATE').get(p.invoice);
    check(inv&&inv.status!=='Cancelled'&&inv.invoice_date.slice(0,7)===period,'Choose a current-period invoice.');
    assertOpen(inv.invoice_date,'Invoice');
    const old=db.prepare('SELECT staff FROM sales_owners WHERE invoice_id=?').get(inv.id)?.staff;
    if(old&&old!==staff)db.prepare('SELECT id FROM public.users WHERE id::text=? FOR UPDATE').get(old);
    check((old||'')===(p.previous||''),'Invoice ownership changed. Refresh first.');
    check(!db.prepare("SELECT 1 FROM pay_runs WHERE period=? AND staff IN (?,?) AND state='Approved' AND (details->>'rate')::numeric>0").get(period,old||'',staff),'A sales-linked payroll is approved. Review payroll before moving this sale.');
    db.prepare('INSERT INTO sales_owners(invoice_id,staff) VALUES(?,?) ON CONFLICT(invoice_id) DO UPDATE SET staff=excluded.staff').run(inv.id,staff);
    id=inv.id;note=' from '+(old||'unassigned');
  }else if(action==='draft'){
    if(run){current();check(run.state==='Draft','This month is already approved.')}
    const data=JSON.stringify(calculate(p.input,net()));
    if(run)db.prepare('UPDATE pay_runs SET details=?,version=version+1 WHERE id=?').run(data,id);
    else id=db.prepare('INSERT INTO pay_runs(staff,period,employee,details,created_by) VALUES(?,?,?,?,?)').run(staff,period,u.full_name,data,user.id).lastInsertRowid;
  }else if(action==='approve'){
    current();check(run.state==='Draft','Salary already posted.');
    check(dayOf(day).slice(0,7)===period,'Post salary in the selected earning month.');
    const x=run.details;
    check(!x.rate||x.netSales===net(),'Sales changed. Save a new draft first.');
    event(db,{day,staff,kind:'Salary',run:id,wages:x.wages,payable:x.net,held:x.held,advance:-x.advance,loan:-x.loan,reference:'Salary '+period});
    db.prepare("UPDATE pay_runs SET state='Approved',version=version+1,approved_by=?,approved_on=? WHERE id=?").run(user.id,day,id);
  }else if(['Payment','Advance','Loan','Recovery','Remittance'].includes(action)){
    const a=amount(p.amount);check(a>0,'Enter a positive amount.');
    const e={staff,kind:action,day,cash:-a,type:p.type,account:Number(p.account),reference:p.reference};
    if(action==='Payment'){
      current();check(run.state==='Approved'&&day>=run.approved_on,'Approve the salary before paying.');
      const due=db.prepare('SELECT sum(payable) AS due FROM pay_events WHERE run_id=?').get(id).due;
      if(p.expectedDue!=null)check(due===Number(p.expectedDue),'The salary balance changed. Refresh first.');
      check(a<=due,'Salary payment exceeds the unpaid balance.');
      e.run=id;e.payable=-a;
    }else if(action==='Remittance')e.held=-a;
    else if(action==='Recovery'){
      check(['loan','advance'].includes(p.bucket),'Choose a recovery type.');
      e.cash=a;e[p.bucket]=-a;
    }else e[action.toLowerCase()]=a;
    id=event(db,e);
  }else if(action==='cancel'||action==='reverse'){
    const reason=String(p.reason||'').trim();
    check(reason.length>=3&&reason.length<=80,'Give a correction reason (3–80 characters).');
    note=' '+reason;
    if(action==='cancel')current();
    const old=action==='reverse'?db.prepare('SELECT * FROM pay_events WHERE id=? AND staff=? AND cash<>0 FOR UPDATE').get(p.event,staff):
     db.prepare("SELECT * FROM pay_events WHERE run_id=? AND kind='Salary' AND reversed_id IS NULL").get(id);
    if(action==='reverse'||run.state==='Approved'){
      check(old&&!old.reversed_id&&!db.prepare('SELECT 1 FROM pay_events WHERE reversed_id=?').get(old.id),'Already reversed or unavailable.');
      check(day>=old.day,'Reversal cannot precede the original transaction.');
      if(action==='cancel'){
        assertOpen(old.day,'Salary');
        check(!db.prepare("SELECT 1 FROM pay_events a WHERE run_id=? AND kind='Payment' AND reversed_id IS NULL AND NOT EXISTS(SELECT 1 FROM pay_events b WHERE b.reversed_id=a.id)").get(id),'Reverse payments first.');
      }
      const e={staff,kind:old.kind,day,reverse:old.id,run:old.run_id,type:old.account_type,account:old.account_id,reference:'Reverse '+old.id+' '+reason};
      for(const k of ['wages','payable','held','advance','loan','cash'])e[k]=-old[k];
      id=event(db,e);
    }
    if(action==='cancel')db.prepare("UPDATE pay_runs SET state='Cancelled',version=version+1 WHERE id=?").run(run.id);
  }else throw Error('Unknown payroll action.');
  db.prepare("INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,?,'payroll',?,?)").run(user.id,'Payroll '+action,id||0,period+' '+staff+note);
  return {id};
 })();
}
function journal(db,entry,acctOf){
 const accounts={wages:['6200','Salaries & Wages','Expense'],payable:['PR-PAY','Salaries payable','Liability'],held:['PR-HOLD','Payroll deductions payable','Liability'],advance:['PR-ADV','Staff advances','Asset'],loan:['PR-LOAN','Staff loans','Asset']};
 for(const e of db.prepare('SELECT * FROM pay_events ORDER BY id').all()){
  const legs=[];
  for(const [k,[code,name,type]] of Object.entries(accounts)){
    const a=e[k]*(type==='Liability'?-1:1);
    if(a)legs.push({acc:{code,name,type},dr:Math.max(0,a),cr:Math.max(0,-a)});
  }
  if(e.cash)legs.push({acc:acctOf(e.account_type,e.account_id).acc,dr:Math.max(0,e.cash),cr:Math.max(0,-e.cash)});
  entry({date:e.day,source:'Payroll',ref:'PR-'+e.id,description:(e.reversed_id?'Reversal · ':'')+e.kind,legs});
 }
}
module.exports={desk,journal,calculate};
