const { getDb } = require('../../src/database/db');
const money = require('./money');
const creditNotes = require('./creditNoteService');

/**
 * Visa fees and rejections.
 *  - Fee schedule: the default government fee and service charge for a country + visa type. A visa application can start from
 *    these and still be changed per applicant.
 *  - Rejection: marks the application Rejected with a reason and, when invoice / supplier-bill ids are given, posts the money side:
 *    a customer credit note (what the applicant gets back) and a supplier credit note (what the embassy / agent credits the agency).
 */
const norm = (v) => String(v || '').trim();

function listFees() {
  return getDb().prepare('SELECT * FROM visa_fee_schedule ORDER BY country COLLATE NOCASE, visa_type COLLATE NOCASE').all();
}
function saveFee(p) {
  const country = norm(p.country);
  if (!country) throw new Error('Country is required.');
  const gov = money.round2(p.gov_fee); const svc = money.round2(p.service_charge);
  if (gov < 0 || svc < 0) throw new Error('Fees cannot be negative.');
  const db = getDb();
  const visaType = norm(p.visa_type);
  const existing = db.prepare('SELECT id FROM visa_fee_schedule WHERE LOWER(country) = LOWER(?) AND LOWER(visa_type) = LOWER(?)').get(country, visaType);
  if (existing) { db.prepare('UPDATE visa_fee_schedule SET gov_fee = ?, service_charge = ?, notes = ? WHERE id = ?').run(gov, svc, p.notes || null, existing.id); return { id: existing.id, updated: true }; }
  return { id: db.prepare('INSERT INTO visa_fee_schedule (country, visa_type, gov_fee, service_charge, notes) VALUES (?, ?, ?, ?, ?)').run(country, visaType, gov, svc, p.notes || null).lastInsertRowid, updated: false };
}
function removeFee(id) {
  if (!getDb().prepare('DELETE FROM visa_fee_schedule WHERE id = ?').run(id).changes) throw new Error('Fee entry not found.');
  return { success: true };
}
/** Exact country + type first, then the country's "any type" entry; null when nothing is set up. */
function suggest(country, visaType) {
  const db = getDb();
  const c = norm(country); if (!c) return null;
  const t = norm(visaType);
  const row = (t && db.prepare('SELECT * FROM visa_fee_schedule WHERE LOWER(country) = LOWER(?) AND LOWER(visa_type) = LOWER(?)').get(c, t))
    || db.prepare("SELECT * FROM visa_fee_schedule WHERE LOWER(country) = LOWER(?) AND visa_type = ''").get(c);
  return row ? { gov_fee: row.gov_fee, service_charge: row.service_charge, selling_price: money.add(row.gov_fee, row.service_charge) } : null;
}

/** Fills selling_price from the two fees when it was not given; keeps an explicit price. Used by visa create / update. */
function applyFees(payload, current = null) {
  const has = (k) => payload[k] !== undefined && payload[k] !== null && payload[k] !== '';
  if (!has('gov_fee') && !has('service_charge')) return payload;
  const gov = money.round2(has('gov_fee') ? payload.gov_fee : current && current.gov_fee);
  const svc = money.round2(has('service_charge') ? payload.service_charge : current && current.service_charge);
  if (gov < 0 || svc < 0) throw new Error('Fees cannot be negative.');
  const out = { ...payload, gov_fee: gov, service_charge: svc };
  if (!has('selling_price')) out.selling_price = money.add(gov, svc);
  return out;
}

function reject(visaId, p = {}, userId = null) {
  const db = getDb();
  const v = db.prepare('SELECT * FROM visa_applications WHERE id = ?').get(visaId);
  if (!v) throw new Error('Visa application not found.');
  if (v.status === 'Rejected') throw new Error('This application is already rejected.');
  if (['Approved', 'Expired'].includes(v.status)) throw new Error(`A visa that is ${v.status.toLowerCase()} cannot be rejected.`);
  const reason = norm(p.reason);
  if (!reason) throw new Error('Please enter the reason for the rejection.');
  const refund = money.round2(p.customer_refund_amount); const credit = money.round2(p.supplier_credit_amount);
  if (refund < 0 || credit < 0) throw new Error('Amounts cannot be negative.');
  const tx = db.transaction(() => {
    const fresh=db.prepare('SELECT status,workflow_revision FROM visa_applications WHERE id=? FOR UPDATE').get(visaId);
    if(!fresh||fresh.status!==v.status||fresh.workflow_revision!==v.workflow_revision)throw Error('Application changed. Reload before rejecting.');
    if(!!p.invoice_id!==(refund>0)||!!p.supplier_invoice_id!==(credit>0))throw Error('Enter both the credit and its invoice or bill, or leave both blank.');
    if(refund){
      const invoice=db.prepare('SELECT customer_id,booking_id FROM invoices WHERE id=? FOR UPDATE').get(p.invoice_id);
      if(!invoice||invoice.customer_id!==v.customer_id||(invoice.booking_id||null)!==(v.booking_id||null))throw Error('Invoice must match the visa customer and booking.');
    }
    if(credit){
      const bill=db.prepare('SELECT supplier_id,booking_id FROM supplier_invoices WHERE id=? FOR UPDATE').get(p.supplier_invoice_id);
      if(!bill||!v.supplier_id||bill.supplier_id!==v.supplier_id||(bill.booking_id||null)!==(v.booking_id||null))throw Error('Bill must match the visa supplier and booking.');
    }
    require('./travelWorkflow').log('Visa',visaId,'Rejected',reason);
    let ccn = null; let scn = null;
    const text = `Visa rejected (${v.country}${v.visa_type ? ' ' + v.visa_type : ''}, application #${v.id}): ${reason}`;
    if (p.invoice_id && refund > 0) ccn = creditNotes.createCustomerCredit({ invoice_id: p.invoice_id, amount: refund, reason: text }, userId).id;
    if (p.supplier_invoice_id && credit > 0) scn = creditNotes.createSupplierCredit({ supplier_invoice_id: p.supplier_invoice_id, amount: credit, reason: text }, userId).id;
    db.prepare("UPDATE visa_applications SET status = 'Rejected', workflow_revision=workflow_revision+1,rejection_reason = ?, rejected_at = datetime('now') WHERE id = ?").run(reason, visaId);
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Visa Rejected', 'visa_application', ?, ?)").run(userId, visaId, text);
    return { customer_credit_note_id: ccn, supplier_credit_note_id: scn };
  });
  const result = tx();
  require('./groupLinkService').refreshForVisa(v);
  return result;
}

module.exports = { listFees, saveFee, removeFee, suggest, applyFees, reject };
