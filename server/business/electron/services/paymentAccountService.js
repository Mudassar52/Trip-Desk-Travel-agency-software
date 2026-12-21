const paymentMethod=require('./paymentMethod');
const {getDb}=require('../../src/database/db');
const lock=require('./periodLockService');
const money=require('./money');

const sources={
  payments:{prefix:'PAY',kind:'CustomerPayment',direction:'In'},
  supplier_payments:{prefix:'SPAY',kind:'SupplierPayment',direction:'Out'},
  supplier_advance_returns:{prefix:'SRET',kind:'Supplier Advance Return',direction:'In'},
  supplier_refund_receipts:{prefix:'SREF',kind:'Supplier Refund',direction:'In',ref:'supplier_refund_receipt'}
};
function table(type){
  if(type==='Cash')return 'cash_accounts';
  if(type==='Bank')return 'bank_accounts';
  throw Error('Select a Cash or Bank account.');
}
function review(db,p,write){
  const {source,id,toType,toId}=p;
  if(typeof source!=='string'||!Object.hasOwn(sources,source)||!Number.isSafeInteger(id)||!Number.isSafeInteger(toId))
    throw Error('Choose a payment and an account.');
  const spec=sources[source];
  const suffix=write?' FOR UPDATE':'';
  const row=db.prepare(`SELECT * FROM ${source} WHERE id=?${suffix}`).get(id);
  if(!row||row.status&&row.status!=='Active')throw Error('Payment removed or voided. Refresh the list.');
  if(!row.account_id||!row.account_type)throw Error('Use Unlinked Payments for this entry.');
  if(row.account_type===toType&&row.account_id===toId)throw Error('Select a different account.');
  const day=(row.payment_date||row.receipt_date).slice(0,10);
  lock.assertOpen(day,'Payment');
  const refund=source==='payments'&&row.payment_type==='Refund';
  const kind=refund?'Refund':spec.kind;
  const direction=refund?'Out':spec.direction;
  const history=db.prepare("SELECT id,action FROM audit_logs WHERE record_type=? AND record_id=? AND action IN ('Account linked','Payment account changed') ORDER BY id DESC LIMIT 1").get(source,id);
  if(history?.action==='Account linked')throw Error('Use Unlinked Payments → Linked Payments for this historical entry.');
  const postings=db.prepare('SELECT * FROM account_transactions WHERE reference_type=? AND reference_id=?'+suffix).all(spec.ref||source,id);
  const tx=postings[0];
  if(postings.length!==1||tx.account_type!==row.account_type||tx.account_id!==row.account_id||
    tx.direction!==direction||tx.transaction_type!==kind||tx.transaction_date.slice(0,10)!==day||
    !(row.amount>0)||row.amount!==tx.amount||!money.eq(row.received_amount??row.account_amount??row.amount,row.amount))
    throw Error('The original posting does not match this payment. Reconcile it before changing accounts.');
  // Both account rows use the same lock order as transfers.
  const pair=[[table(row.account_type),row.account_id],[table(toType),toId]];
  const result=new Map();
  for(const [name,key] of pair.sort()){
    const a=db.prepare(`SELECT * FROM ${name} WHERE id=?${suffix}`).get(key);
    if(!a)throw Error('Account not found.');
    result.set(name+key,a);
  }
  const old=result.get(table(row.account_type)+row.account_id),next=result.get(table(toType)+toId);
  if(next.status!=='Active')throw Error('Select an active destination account.');
  if(old.currency!==next.currency||(row.currency&&row.currency!==next.currency))throw Error('Check the payment and account currencies.');
  const delta=direction==='In'?row.amount:-row.amount;
  return {source,id,number:spec.prefix+'-'+String(id).padStart(5,'0'),day,amount:row.amount,direction,
    ...paymentMethod.methods(row,toType),transactionId:tx.id,version:history?.id||0,fromType:row.account_type,fromId:old.id,fromName:old.account_name,
    fromBalance:old.current_balance,fromAfter:money.sub(old.current_balance,delta),
    toType,toId,toName:next.account_name,toBalance:next.current_balance,toAfter:money.add(next.current_balance,delta)};
}
function change(p,userId){
  const db=getDb();
  return db.transaction(()=>{
    const x=review(db,p,true);
    if(Object.keys(x).some(k=>x[k]!==p[k]))throw Error('Payment or balance changed. Refresh the preview.');
    const reason=typeof p.reason==='string'?p.reason.trim():'';
    if(!reason||reason.length>300)throw Error('Enter a correction reason of up to 300 characters.');
    if(x.fromAfter<0||x.toAfter<0)throw Error('Insufficient balance to change the payment account.');
    const {source,id,toType,toId}=x;
    if(source==='payments'&&x.direction==='Out'){
      const refunds=db.prepare('SELECT * FROM refunds WHERE payment_id=? FOR UPDATE').all(id);
      if(refunds.length>1||refunds.some(r=>r.account_type!==x.fromType||r.account_id!==x.fromId||r.refund_amount!==x.amount))
        throw Error('Refund does not match the payment.');
      db.prepare('UPDATE refunds SET account_type=?, account_id=?, payment_method=? WHERE payment_id=?').run(toType,toId,x.toMethod,id);
    }
    // Move the single existing posting. Party ledgers and invoice allocations stay intact.
    db.prepare(`UPDATE ${table(x.fromType)} SET current_balance=? WHERE id=?`).run(x.fromAfter,x.fromId);
    db.prepare(`UPDATE ${table(toType)} SET current_balance=? WHERE id=?`).run(x.toAfter,toId);
    paymentMethod.assign(db,source,id,toType,toId,x.toMethod);
    db.prepare('UPDATE account_transactions SET account_type=?,account_id=? WHERE id=?').run(toType,toId,x.transactionId);
    db.prepare("INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,'Payment account changed',?,?,?)")
      .run(userId,source,id,JSON.stringify({...x,reason}));
    return x;
  })();
}
module.exports={preview:p=>review(getDb(),p,false),change};

// Historical method corrections must never create, reverse or move a posting.
function reviewMethod(db,p,write){
  const {source,id}=p;
  if(!['payments','supplier_payments','supplier_refund_receipts','expenses'].includes(source)||!Number.isSafeInteger(id))
    throw Error('Choose a valid payment.');
  const row=db.prepare('SELECT * FROM '+source+' WHERE id=?'+(write?' FOR UPDATE':'')).get(id);
  if(!row || (row.status && row.status!=='Active') || !row.account_id ||
      !paymentMethod.conflicts(row.account_type,row.payment_method))
    throw Error('This entry no longer needs a method correction. Refresh the list.');
  const day=(row.payment_date||row.receipt_date||row.expense_date).slice(0,10);
  lock.assertOpen(day,'Payment method correction');
  const account=db.prepare('SELECT account_name FROM '+table(row.account_type)+' WHERE id=?').get(row.account_id);
  if(!account)throw Error('The linked account was not found.');
  const prefix=source==='expenses'?'EXP':sources[source].prefix;
  return {source,id,number:prefix+'-'+String(id).padStart(5,'0'),day,amount:row.amount,
    accountId:row.account_id,accountType:row.account_type,accountName:account.account_name,
    fromMethod:row.payment_method,toMethod:paymentMethod.standard(row.account_type)};
}

function correctMethod(p,userId){
  const db=getDb();
  return db.transaction(()=>{
    const x=reviewMethod(db,p,true);
    if(Object.keys(x).some(k=>x[k]!==p[k]))throw Error('Entry changed. Reopen the correction.');
    const reason=typeof p.reason==='string'?p.reason.trim():'';
    if(!reason||reason.length>300)throw Error('Enter a correction reason of up to 300 characters.');
    const {source,id,toMethod}=x;
    const related=source==='payments'?['refunds','payment_id','refund_amount']:
      source==='expenses'?['commissions','expense_id','commission_amount']:null;
    if(related){
      const [name,key,amount]=related;
      const rows=db.prepare('SELECT * FROM '+name+' WHERE '+key+'=? FOR UPDATE').all(id);
      if(rows.length>1||rows.some(r=>r.account_type!==x.accountType||r.account_id!==x.accountId||!money.eq(r[amount],x.amount)))
        throw Error('The related record does not match the payment. Review the account and amount.');
      if(rows.length){
        x.related={table:name,id:rows[0].id,fromMethod:rows[0].payment_method};
        db.prepare('UPDATE '+name+' SET payment_method=? WHERE id=?').run(toMethod,rows[0].id);
      }
    }
    if(source==='payments'){
      db.prepare("UPDATE payments SET payment_method=?, notes=CASE WHEN notes='Invoice receipt - ' || payment_method THEN 'Invoice receipt - ' || ? ELSE notes END WHERE id=?").run(toMethod,toMethod,id);
    }else db.prepare('UPDATE '+source+' SET payment_method=? WHERE id=?').run(toMethod,id);
    db.prepare("INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,'Payment method corrected',?,?,?)")
      .run(userId,source,id,JSON.stringify({...x,reason}));
    return x;
  })();
}
module.exports.previewMethod=p=>reviewMethod(getDb(),p,false);
module.exports.correctMethod=correctMethod;
