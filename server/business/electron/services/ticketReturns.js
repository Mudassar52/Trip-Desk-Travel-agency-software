const money = require('./money');
const lock = require('./periodLockService');

// Call inside the ticket event transaction with both documents locked.
function reserve(db, ticket, payload, amount, supplier, date) {
  const id = supplier ? payload.supplier_invoice_id : payload.invoice_id;
  if (!id) return null;
  const table = supplier ? 'supplier_invoices' : 'invoices';
  const field = supplier ? 'supplier_invoice_id' : 'invoice_id';
  const doc = db.prepare('SELECT * FROM '+table+' WHERE id=? FOR UPDATE').get(id);
  if (!doc || doc.status === 'Cancelled' || doc.booking_id !== ticket.booking_id) throw Error('Check the linked document.');
  if (doc.remaining_amount > 0) return null;
  if (!payload.paid_return) throw Error('Fully paid document. Confirm the ticket return in Air Tickets.');
  if(date<String(doc.invoice_date || '').slice(0,10)) throw Error('Ticket cancellation cannot precede the invoice or bill.');
  lock.assertOpen(date,'Ticket return');
  if (doc.currency && doc.currency !== require('./currencyService').getCurrency()) throw Error('Ticket returns require a base currency document.');
  if (supplier && doc.tax>0) throw Error('A taxed supplier bill needs a separate tax adjustment.');
  const credit = db.prepare("SELECT COALESCE(SUM(amount),0) AS n FROM credit_notes WHERE "+field+"=? AND status='Active' AND note_type='Credit'").get(id).n;
  const reserved = supplier
    ? db.prepare('SELECT COALESCE(SUM(supplier_amount),0) AS n FROM ticket_events WHERE paid_bill_id=?').get(id).n
    : db.prepare('SELECT COALESCE(SUM(outstanding),0) AS n FROM ticket_returns WHERE paid_invoice_id=?').get(id).n;
  if (money.gt(amount,money.sub(money.sub(doc.paid_amount,credit),reserved))) throw Error('Ticket return exceeds the unallocated paid amount.');
  return id;
}

function link(db,id,t,invoice,bill,amount,reason) {
  db.prepare('UPDATE ticket_events SET paid_invoice_id=?,paid_bill_id=? WHERE id=?').run(invoice,bill,id);
  if(bill) db.prepare(`INSERT INTO supplier_cancellation_settlements
    (ticket_event_id,booking_id,supplier_id,original_payable,paid_to_supplier,supplier_charge,refund_due,notes)
    VALUES (?,?,?,?,?,?,?,?)`).run(id,t.booking_id,t.supplier_id,t.supplier_cost,t.supplier_cost,money.sub(t.supplier_cost,amount),amount,reason);
}

function payout(db,p,amount,date) {
  const table=p.account_type==='Cash'?'cash_accounts':'bank_accounts';
  if(!['Bank','Cash'].includes(p.account_type) || !db.prepare("SELECT id FROM "+table+" WHERE id=? AND status='Active'").get(p.account_id||null))throw Error('Choose an active cash or bank account.');
  if(p.advance_source_id!=null || p.cancellation_id!=null) throw Error('Choose one refund source.');
  db.prepare('SELECT id FROM ticket_events WHERE id=? FOR UPDATE').get(p.ticket_event_id);
  const r=db.prepare('SELECT * FROM ticket_returns WHERE id=?').get(p.ticket_event_id);
  if(!r || !r.paid_invoice_id || r.paid_invoice_id!==p.invoice_id || r.booking_id!==p.booking_id || r.customer_id!==p.customer_id)
    throw Error('Check ticket, invoice, booking and customer.');
  if(date<r.event_date)throw Error('Refund cannot precede the ticket cancellation.');
  if(!money.eq(r.outstanding,p.expected_remaining) || amount>r.outstanding || amount!==Number(p.refund_amount))
    throw Error('Check the remaining ticket refund and refresh.');
  if(!String(p.reference||'').trim() || db.prepare('SELECT r.id FROM refunds r JOIN payments p ON p.id=r.payment_id WHERE r.ticket_event_id=? AND LOWER(TRIM(p.reference))=LOWER(?)').get(r.id,String(p.reference).trim()))
    throw Error('Enter a unique ticket refund reference.');
  return r;
}
module.exports={reserve,link,payout};
