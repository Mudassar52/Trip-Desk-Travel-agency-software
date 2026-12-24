const {getDb}=require('../../src/database/db');
const money=require('./money');
const {resolvePaymentDate}=require('./dateUtil');
const lock=require('./periodLockService');
const accounts=require('./accountService');
const ledger=require('./supplierLedgerService');

// Lock the same source row as manual and automatic allocation before computing the balance.
function check(db, supplier, input) {
  require('./paymentMethod').assertCompatible(input.account_type,input.payment_method);
  const id=Number(input.advance_source_id);
  const amount=money.round2(input.refund_amount);
  const ref=String(input.reference||'').trim();
  const reason=String(input.reason||'').trim();
  if(!Number.isSafeInteger(id)||id<1||amount<=0||amount!==Number(input.refund_amount)) throw Error('Select an advance and enter a positive amount with up to two decimals.');
  if(!ref||ref.length>120||!reason)throw Error('Enter a receipt reference and a reason.');
  if(!['Cash','Bank'].includes(input.account_type)||!Number.isSafeInteger(Number(input.account_id))||Number(input.account_id)<1)throw Error('Choose a cash or bank account.');
  const table=input.account_type==='Cash'?'cash_accounts':'bank_accounts';
  if(!db.prepare("SELECT id FROM "+table+" WHERE id=? AND status='Active'").get(input.account_id))throw Error('Choose an active cash or bank account.');
  if(input.booking_id||input.invoice_id||input.quotation_id||input.cancellation_id)throw Error('An advance return cannot be linked to a booking or invoice.');
  const p=db.prepare(supplier?'SELECT * FROM supplier_payments WHERE id=? FOR UPDATE':'SELECT * FROM payments WHERE id=? FOR UPDATE').get(id);
  if(!p||p.booking_id||p.invoice_id||p.supplier_invoice_id||
    (supplier?p.supplier_id!==Number(input.supplier_id):p.customer_id!==Number(input.customer_id)||p.payment_type!=='Advance'))
    throw Error('Select an unused standalone advance for this party.');
  if(p.quotation_id&&!db.prepare("SELECT id FROM quotations WHERE id=? AND status IN ('Rejected','Expired')").get(p.quotation_id))
    throw Error('This advance is held for a quotation. Resolve the quotation first.');
  const date=resolvePaymentDate(db,input.refund_date)||db.prepare("SELECT date('now') AS d").get().d;
  if(date.slice(0,10)<String(p.payment_date).slice(0,10))throw Error('The return cannot be dated before the advance.');
  lock.assertOpen(date,'Advance return');
  const from=supplier?'supplier_advance_returns WHERE supplier_payment_id=?':'payments WHERE advance_source_id=?';
  if(db.prepare('SELECT id FROM '+from+' AND LOWER(TRIM(reference))=LOWER(?)').get(id,ref))
    throw Error('This return reference is already recorded for this advance.');
  const service=supplier?require('./supplierAdvanceService'):require('./advanceService');
  const row=service.availableAdvances(supplier?p.supplier_id:p.customer_id).rows.find(r=>r.id===id);
  if(!row||money.gt(amount,row.available))throw Error('Return exceeds unused advance. Available amount is '+(row?.available||0)+'.');
  return {id,amount,ref,reason,date};
}

function post(db,r,voiding,userId) {
  const description=(voiding?'Voided supplier advance return':'Supplier advance returned')+' #'+r.id+' · Advance #'+r.supplier_payment_id+' · '+r.reference;
  accounts.postTransaction(db,{account_type:r.account_type,account_id:r.account_id,amount:r.amount,
    direction:voiding?'Out':'In',transaction_type:voiding?'Supplier Advance Return Void':'Supplier Advance Return',
    reference_type:'supplier_advance_returns',reference_id:r.id,date:r.receipt_date,description});
  ledger.addEntry(db,{supplier_id:r.supplier_id,supplier_payment_id:r.supplier_payment_id,
    debit:voiding?0:r.amount,credit:voiding?r.amount:0,description,entry_date:r.receipt_date});
  db.prepare("INSERT INTO audit_logs(user_id,action,record_type,record_id,description) VALUES(?,?,'supplier_advance_return',?,?)")
    .run(userId,voiding?'Supplier Advance Return Voided':'Supplier Advance Received Back',r.id,description+' · '+r.amount+' · '+(r.void_reason||r.reason));
}
function receive(input,userId){
  const db=getDb();
  return db.transaction(()=>{
    const {id,amount,ref,reason,date}=check(db,true,input);
    const result=db.prepare(`INSERT INTO supplier_advance_returns
      (supplier_payment_id,supplier_id,amount,receipt_date,account_type,account_id,reference,reason,created_by)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id,input.supplier_id,amount,date,input.account_type,input.account_id,ref,reason,userId);
    const receipt=db.prepare('SELECT * FROM supplier_advance_returns WHERE id=?').get(result.lastInsertRowid);
    post(db,receipt,false,userId);
    return {id:receipt.id,amount};
  })();
}
function history(id){
  return getDb().prepare('SELECT id,amount,receipt_date,reference,reason,status,account_type,void_reason FROM supplier_advance_returns WHERE supplier_payment_id=? ORDER BY id DESC').all(id);
}
function reverse({id,reason},userId){
  const db=getDb();
  return db.transaction(()=>{
    const row=db.prepare("SELECT * FROM supplier_advance_returns WHERE id=? AND status='Active' FOR UPDATE").get(id);
    if(!row||!String(reason||'').trim())throw Error('Choose an active return and give a correction reason.');
    lock.assertOpen(row.receipt_date,'Supplier advance return');
    db.prepare('SELECT id FROM supplier_payments WHERE id=? FOR UPDATE').get(row.supplier_payment_id);
    db.prepare("UPDATE supplier_advance_returns SET status='Voided',void_reason=?,voided_by=?,voided_at=now() WHERE id=?").run(reason,userId,id);
    post(db,{...row,void_reason:reason},true,userId);
    return {success:true};
  })();
}
module.exports={check,receive,history,reverse};
