const paymentMethod=require('./paymentMethod');
const {getDb}=require('../../src/database/db');
const money=require('./money');
const accounts=require('./accountService');
const lock=require('./periodLockService');

const sources={
  payments:{prefix:'PAY',date:'payment_date',native:'received_amount'},
  supplier_payments:{prefix:'SPAY',date:'payment_date',native:'account_amount'},
  expenses:{prefix:'EXP',date:'expense_date'}
};
const unlinked="COALESCE(account_type,'')='' AND account_id IS NULL";

function list({page=1,search='',linked=false}={}){
  const db=getDb();
  const offset=(Math.max(1,Math.min(1000000,Math.trunc(Number(page))||1))-1)*15;
  const filter=linked?"account_type IN ('Cash','Bank') AND account_id IS NOT NULL":unlinked;
  const query=`WITH entries AS (
    SELECT 'payments' AS source,p.id,p.payment_date AS day,p.amount,p.payment_method AS method,
      c.full_name AS party,p.reference,p.payment_type AS kind,p.account_type,p.account_id
    FROM (SELECT * FROM payments WHERE ${filter}) p JOIN customers c ON c.id=p.customer_id
    UNION ALL
    SELECT 'supplier_payments',p.id,p.payment_date,p.amount,p.payment_method,s.name,p.reference,'Supplier payment',p.account_type,p.account_id
    FROM (SELECT * FROM supplier_payments WHERE ${filter}) p JOIN suppliers s ON s.id=p.supplier_id
    UNION ALL
    SELECT 'expenses',id,expense_date,amount,payment_method,description,NULL,'Expense',account_type,account_id
    FROM expenses WHERE ${filter}
  ) SELECT e.*${linked?',l.id AS link_id,COALESCE(ca.account_name,ba.account_name) AS account_name':''} FROM entries e
  ${linked?`JOIN (SELECT DISTINCT ON (record_type,record_id) id,action,record_type,record_id FROM audit_logs
      WHERE action IN ('Account linked','Account unlinked') ORDER BY record_type,record_id,id DESC) l
      ON l.record_type=e.source AND l.record_id=e.id AND l.action='Account linked'
    LEFT JOIN cash_accounts ca ON e.account_type='Cash' AND ca.id=e.account_id
    LEFT JOIN bank_accounts ba ON e.account_type='Bank' AND ba.id=e.account_id`:''}
  WHERE concat_ws(' ',party,reference,kind,e.id,day) LIKE ? ORDER BY day DESC,source,e.id DESC LIMIT 16 OFFSET ?`;
  const term=String(search).trim().slice(0,100).replace(/^(?:S?PAY|EXP)-0*/i,'');
  const rows=db.prepare(query).all('%'+term+'%',offset);
  return {more:rows.length>15,rows:rows.slice(0,15).map(r=>({...r,number:number(r.source,r.id)}))};
}
function number(source,id){return sources[source].prefix+'-'+String(id).padStart(5,'0')}

function inspect(db,p,writing,previous=null,oldType=previous?.type){
  const {source,id,account_type,account_id}=p;
  if(!Object.hasOwn(sources,source)||!Number.isSafeInteger(id)||!Number.isSafeInteger(account_id)||!['Cash','Bank'].includes(account_type))
    throw Error('Select a payment and an account.');
  const suffix=writing?' FOR UPDATE':'';
  const r=db.prepare(`SELECT * FROM ${source} WHERE id=? AND ${previous?'TRUE':unlinked}${suffix}`).get(id);
  if(!r)throw Error('Entry already linked or removed. Refresh the list.');
  const a=db.prepare('SELECT * FROM '+(account_type==='Cash'?'cash_accounts':'bank_accounts')+" WHERE id=? AND status='Active'"+suffix).get(account_id);
  if(!a)throw Error('Select an active account.');
  const {date,native}=sources[source];
  const day=r[date].slice(0,10);
  lock.assertOpen(day,'Original payment');
  if(!(r.amount>0)||money.round2(r.amount)!==r.amount||(native&&r[native]!=null&&!money.eq(r.amount,r[native]))||
    (r.currency&&a.currency&&r.currency!==a.currency))throw Error('Check the original amount and currency before linking.');
  if(!previous&&db.prepare('SELECT id FROM account_transactions WHERE reference_type=? AND reference_id=? LIMIT 1').get(source,id))
    throw Error('An account posting already exists for this entry. Reconcile it before linking.');
  const incoming=source==='payments'&&r.payment_type!=='Refund';
  const direction=incoming?'In':'Out';
  const kind=source==='expenses'?'Expense':source==='supplier_payments'?'SupplierPayment':incoming?'CustomerPayment':'Refund';
  const manual=db.prepare(`SELECT id,transaction_date,description FROM account_transactions
    WHERE account_type=? AND account_id=? AND direction=? AND amount=? AND transaction_type=?
    AND reference_type='manual' AND reference_id IS NULL AND left(transaction_date,10)=?
    ORDER BY id DESC LIMIT 100${suffix}`).all(account_type,account_id,direction,r.amount,incoming?'Deposit':'Withdrawal',day);
  const delta=incoming?r.amount:-r.amount;
  return {...paymentMethod.methods(r,account_type,oldType),amount:r.amount,day,kind,direction,manual,balance:a.current_balance,opening:a.opening_balance,
    after:money.add(a.current_balance,delta),adjusted:money.sub(a.opening_balance,delta),created:a.created_at};
}

function link(p,userId,oldType){
  const db=getDb();
  return db.transaction(()=>{
    const x=inspect(db,p,true,null,oldType);
    const {source,id,account_type,account_id,mode,manualId}=p;
    if(!['post','opening','match'].includes(mode)||!String(p.reason||'').trim())throw Error('Choose how the amount was recorded and enter a reason.');
    if(p.amount!==x.amount||p.balance!==x.balance||p.opening!==x.opening||p.day!==x.day||p.direction!==x.direction)
      throw Error('Payment or account changed. Review the updated balance before linking.');
    const description='Linked '+number(source,id)+' · '+String(p.reason).trim().slice(0,300);
    if(mode==='match'){
      const old=x.manual.find(m=>m.id===manualId);
      if(!old)throw Error('The matching manual entry is no longer available.');
      db.prepare('UPDATE account_transactions SET transaction_type=?,reference_type=?,reference_id=?,description=? WHERE id=?')
        .run(x.kind,source,id,[old.description,description].filter(Boolean).join(' · '),manualId);
    }else{
      if(mode==='opening'){
        lock.assertOpen(x.created,'Account opening balance');
        if(x.adjusted<0)throw Error('The opening balance cannot cover this receipt.');
      }
      accounts.postTransaction(db,{account_type,account_id,amount:x.amount,direction:x.direction,transaction_type:x.kind,
        reference_type:source,reference_id:id,date:x.day,description}, {fromOpening:mode==='opening'});
    }
    paymentMethod.assign(db,source,id,account_type,account_id,x.toMethod);
    if(source==='payments'&&x.kind==='Refund'){
      const refund=db.prepare('SELECT * FROM refunds WHERE payment_id=? FOR UPDATE').get(id);
      if(refund){
        if(refund.account_id||refund.account_type||!money.eq(refund.refund_amount,x.amount))throw Error('Refund record does not match the payment.');
        db.prepare('UPDATE refunds SET account_type=?, account_id=?, payment_method=? WHERE payment_id=?').run(account_type,account_id,x.toMethod,id);
      }
    }
    if(source==='expenses')db.prepare('UPDATE commissions SET account_type=?,account_id=?,payment_method=? WHERE expense_id=?').run(account_type,account_id,x.toMethod,id);
    const balance=mode==='post'?x.after:x.balance;
    db.prepare("INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,'Account linked',?,?,?)")
      .run(userId,source,id,description+' · '+account_type+' #'+account_id+' · '+mode+(mode==='match'?' #'+manualId:'')+
        ' · '+x.direction+' '+x.amount+' · balance '+x.balance+' to '+balance+' · opening '+x.opening+' to '+(mode==='opening'?x.adjusted:x.opening));
    return {balance};
  })();
}

// Only the original owner linking tool produced this audit suffix and posting description.
// Require both, so a regular payment cannot be converted into an unlinked one.
function original(db,p,writing){
  const {source,id,link_id}=p;
  if(!Object.hasOwn(sources,source)||!Number.isSafeInteger(id)||!Number.isSafeInteger(link_id))throw Error('Choose a linked entry.');
  const suffix=writing?' FOR UPDATE':'';
  const r=db.prepare(`SELECT * FROM ${source} WHERE id=?${suffix}`).get(id);
  const log=db.prepare("SELECT id,action,description FROM audit_logs WHERE record_type=? AND record_id=? AND action IN ('Account linked','Account unlinked') ORDER BY id DESC LIMIT 1").get(source,id);
  if(!r||!r.account_id||log?.id!==link_id||log.action!=='Account linked')throw Error('This link changed or was removed. Refresh the list.');
  const parsed=log.description.match(/ · (Cash|Bank) #(\d+) · (post|opening|match)(?: #(\d+))? · (In|Out) ([\d.e+-]+) · balance [\d.e+-]+ to [\d.e+-]+ · opening [\d.e+-]+ to [\d.e+-]+$/);
  const entries=db.prepare('SELECT * FROM account_transactions WHERE reference_type=? AND reference_id=?'+suffix).all(source,id);
  const tx=entries[0];
  const day=r[sources[source].date].slice(0,10);
  const direction=source==='payments'&&r.payment_type!=='Refund'?'In':'Out';
  const invalid=()=>{throw Error('The original posting has changed. Reconcile it before correcting the link.')};
  if(!parsed||entries.length!==1||parsed[1]!==r.account_type||Number(parsed[2])!==r.account_id||
    parsed[5]!==direction||Number(parsed[6])!==r.amount||tx.amount!==r.amount||tx.account_type!==r.account_type||
    tx.account_id!==r.account_id||tx.direction!==direction||tx.transaction_date.slice(0,10)!==day)invalid();
  const mode=parsed[3];
  const desc=log.description.slice(0,parsed.index);
  if(!desc.startsWith('Linked '+number(source,id)+' · '))invalid();
  let manualDescription=null;
  if(mode==='match'){
    if(tx.id!==Number(parsed[4])||!(tx.description===desc||tx.description.endsWith(' · '+desc)))invalid();
    if(tx.description!==desc)manualDescription=tx.description.slice(0,-desc.length-3);
  }else if(tx.description!==desc)invalid();
  lock.assertOpen(day,'Original payment');
  const table=r.account_type==='Cash'?'cash_accounts':'bank_accounts';
  const a=db.prepare('SELECT * FROM '+table+' WHERE id=?'+suffix).get(r.account_id);
  if(!a)invalid();
  if(mode==='opening')lock.assertOpen(a.created_at,'Opening balance');
  const delta=direction==='In'?r.amount:-r.amount;
  const view={link_id,amount:r.amount,day,direction,mode,type:r.account_type,id:r.account_id,name:a.account_name,
    balance:a.current_balance,opening:a.opening_balance,
    after:mode==='post'?money.sub(a.current_balance,delta):a.current_balance,
    adjusted:mode==='opening'?money.add(a.opening_balance,delta):a.opening_balance};
  return {view,table,tx,manualDescription};
}
function previewCorrection(p){
  const db=getDb();
  const {view}=original(db,p,false);
  if(p.unlinkOnly)return {previous:view};
  if(p.account_type===view.type&&p.account_id===view.id)throw Error('Choose a different account.');
  return {previous:view,...inspect(db,p,false,view)};
}
function correct(p,userId){
  const db=getDb();
  return db.transaction(()=>{
    const {source,id,reason}=p;
    if(typeof p.unlinkOnly!=='boolean'||typeof reason!=='string'||!reason.trim())throw Error('Choose an action and give a correction reason.');
    const {view:v,table,tx,manualDescription}=original(db,p,true);
    if(Object.keys(v).some(k=>p.previous?.[k]!==v[k]))throw Error('Account or payment changed. Refresh the preview.');
    if(v.after<0||v.adjusted<0)throw Error('Insufficient balance to undo the original link.');
    if(!p.unlinkOnly&&p.account_type===v.type&&p.account_id===v.id)throw Error('Choose a different account.');
    if(v.mode==='match'){
      db.prepare("UPDATE account_transactions SET transaction_type=?,reference_type='manual',reference_id=NULL,description=? WHERE id=?")
        .run(v.direction==='In'?'Deposit':'Withdrawal',manualDescription,tx.id);
    }else{
      // Retain a complete snapshot in the audit trail and remove only the generated account posting.
      db.prepare('UPDATE '+table+' SET current_balance=?,opening_balance=? WHERE id=?').run(v.after,v.adjusted,v.id);
      db.prepare('DELETE FROM account_transactions WHERE id=?').run(tx.id);
    }
    if(source==='payments'||source==='expenses'){
      const other=source==='payments'?'refunds':'commissions';
      const field=source==='payments'?'payment_id':'expense_id';
      const rows=db.prepare('SELECT * FROM '+other+' WHERE '+field+'=? FOR UPDATE').all(id);
      if(rows.some(row=>row.account_type!==v.type||row.account_id!==v.id))throw Error('Linked record does not match the account.');
      db.prepare('UPDATE '+other+' SET account_type=NULL,account_id=NULL WHERE '+field+'=?').run(id);
    }
    db.prepare('UPDATE '+source+' SET account_type=NULL,account_id=NULL WHERE id=?').run(id);
    db.prepare("INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,'Account unlinked',?,?,?)")
      .run(userId,source,id,JSON.stringify({reason:reason.trim().slice(0,300),previous:v,posting:tx}));
    // The nested transaction is a savepoint. A failed replacement rolls back the unlink too.
    return p.unlinkOnly?{balance:v.after}:link(p,userId,v.type);
  })();
}
module.exports={list,preview:p=>inspect(getDb(),p,false),link,previewCorrection,correct};
