const money = require('./money');
const session = require('./sessionService');

// Run inside invoice creation, after booking receipts and any new payments.
// Allocations consume the original payment. They never move cash again.
module.exports = function autoAdvance(db, invoiceId, supplier = false) {
  const user = session.current();
  const scope = supplier ? 'supplier_payments' : 'payments';
  if (!user?.permissions?.[scope]?.create) return 0;
  const table = supplier ? 'supplier_invoices' : 'invoices';
  const invoice = db.prepare('SELECT * FROM '+table+' WHERE id=? FOR UPDATE').get(invoiceId);
  if (!invoice || invoice.status === 'Cancelled' || invoice.remaining_amount <= 0) return 0;
  if (invoice.booking_id && db.prepare("SELECT id FROM bookings WHERE id=? AND status='Cancelled'").get(invoice.booking_id)) return 0;
  const service = supplier ? require('./supplierAdvanceService') : require('./advanceService');
  const party = supplier ? invoice.supplier_id : invoice.customer_id;
  // Serialize two desks creating invoices for the same party.
  db.prepare('SELECT id FROM '+(supplier?'suppliers':'customers')+' WHERE id=? FOR UPDATE').get(party);
  let left = invoice.remaining_amount;
  for (const payment of service.availableAdvances(party).rows) {
    if (left <= 0) break;
    if (payment.currency && invoice.currency && payment.currency !== invoice.currency) continue;
    const amount = money.round2(Math.min(left,payment.available));
    if (amount <= 0) continue;
    const keys = supplier ? {supplierPaymentId:payment.id,supplierInvoiceId:invoiceId} : {paymentId:payment.id,invoiceId};
    service.applyToInvoice({...keys,amount,notes:'Automatically applied when invoice was created'});
    left = money.sub(left,amount);
  }
  return money.sub(invoice.remaining_amount,left);
};
