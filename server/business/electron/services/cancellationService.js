const {standard:accountMethod,assertCompatible}=require('./paymentMethod');
/**
 * Booking cancellation with fee / penalty / refund working-out.
 *
 * Before this, cancelling a booking only changed its status. Now:
 *   preview()  works out, from the dates and the saved policies, what the suppliers will charge the agency, the agency's own
 *              cancellation fee, what the customer has paid, and the refund that is left.
 *   cancel()   applies it in ONE transaction: the booking becomes Cancelled (seats are freed, commissions re-synced - the same
 *              path as editing the booking), a cancellation record keeps every figure, and the refund is created through the
 *              normal refund path (customer ledger, invoice and booking balances) - or held for approval when approvals are on.
 *
 * Policies (cancellation_policy_tiers): per supplier ("cancel 30+ days before: free; 15-29: 25%; under 7: 100%") and one set for the
 * agency itself (supplier_id NULL). Nothing is guessed: no policy = no fee, and the preview says so. Every number is editable
 * before it is applied.
 */
const { getDb } = require('../../src/database/db');
const money = require('./money');
const bookingPaidSync = require('./bookingPaidSync');

const LINE_TABLES = [
  { type: 'Flight', table: 'flights', label: "COALESCE(NULLIF(booking_reference, ''), 'Flight #' || id)" },
  { type: 'Hotel', table: 'hotels', label: "COALESCE(NULLIF(hotel_name, ''), 'Hotel #' || id)" },
  { type: 'Visa', table: 'visa_applications', label: "COALESCE(NULLIF(visa_type, ''), 'Visa #' || id)" },
  { type: 'Transport', table: 'transportation', label: "COALESCE(NULLIF(transport_type, ''), 'Transport #' || id)" },
  { type: 'Other service', table: 'other_services', label: "COALESCE(NULLIF(service_type, ''), 'Service #' || id)" }
];

const isoToday = (db) => db.prepare("SELECT date('now') AS d").get().d;
const isIsoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
const daysBetween = (fromIso, toIso) => Math.round((new Date(`${toIso}T00:00:00Z`).getTime() - new Date(`${fromIso}T00:00:00Z`).getTime()) / 86400000);

// ---------------------------------------------------------------- policies
function getPolicy(supplierId = null) {
  const db = getDb();
  return db.prepare(
    `SELECT id, supplier_id, min_days_before, fee_type, fee_value, notes FROM cancellation_policy_tiers
     WHERE ${supplierId ? 'supplier_id = ?' : 'supplier_id IS NULL'} ORDER BY min_days_before DESC, id`
  ).all(...(supplierId ? [Number(supplierId)] : []));
}

/** Replaces the whole policy of a supplier (or the agency's when supplierId is null) with the tiers given. */
function savePolicy(supplierId, tiers) {
  const db = getDb();
  if (supplierId && !db.prepare('SELECT id FROM suppliers WHERE id = ?').get(Number(supplierId))) throw new Error('Supplier not found.');
  const clean = (Array.isArray(tiers) ? tiers : []).map((t, i) => {
    const days = Number(t.min_days_before);
    const value = Number(t.fee_value);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error(`Row ${i + 1}: "days before departure" must be a whole number, 0 or more.`);
    if (!['Percent', 'Fixed'].includes(t.fee_type)) throw new Error(`Row ${i + 1}: choose Percent or Fixed.`);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Row ${i + 1}: the fee cannot be negative.`);
    if (t.fee_type === 'Percent' && value > 100) throw new Error(`Row ${i + 1}: a percentage cannot be more than 100.`);
    return { min_days_before: days, fee_type: t.fee_type, fee_value: money.round2(value), notes: t.notes ? String(t.notes).slice(0, 200) : null };
  });
  const seen = new Set();
  for (const t of clean) {
    if (seen.has(t.min_days_before)) throw new Error(`Two rows use "${t.min_days_before} days before departure". Each row needs a different number of days.`);
    seen.add(t.min_days_before);
  }
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM cancellation_policy_tiers WHERE ${supplierId ? 'supplier_id = ?' : 'supplier_id IS NULL'}`).run(...(supplierId ? [Number(supplierId)] : []));
    const ins = db.prepare('INSERT INTO cancellation_policy_tiers (supplier_id, min_days_before, fee_type, fee_value, notes) VALUES (?, ?, ?, ?, ?)');
    for (const t of clean) ins.run(supplierId ? Number(supplierId) : null, t.min_days_before, t.fee_type, t.fee_value, t.notes);
  });
  tx();
  return { success: true, count: clean.length };
}

function pickTier(tiers, daysBefore) {
  if (!tiers.length || daysBefore === null || daysBefore === undefined) return null;
  const sorted = [...tiers].sort((a, b) => b.min_days_before - a.min_days_before);
  return sorted.find((t) => t.min_days_before <= daysBefore) || sorted[sorted.length - 1];
}

function feeFor(tier, base) {
  if (!tier || !(base > 0)) return 0;
  const raw = tier.fee_type === 'Percent' ? (base * tier.fee_value) / 100 : tier.fee_value;
  return money.round2(Math.min(raw, base));
}

const describeTier = (t) => (t ? `${t.fee_type === 'Percent' ? `${t.fee_value}%` : `fixed ${t.fee_value}`} (cancelled ${t.min_days_before}+ days before departure)` : '');

// ---------------------------------------------------------------- working out
function preview(bookingId, { cancel_date = null } = {}) {
  const db = getDb();
  const booking = db.prepare('SELECT b.*, c.full_name AS customer_name FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?').get(Number(bookingId));
  if (!booking) throw new Error('Booking not found.');
  if (booking.status === 'Cancelled') throw new Error('This booking is already cancelled.');
  if (booking.status === 'Completed') throw new Error('A completed booking cannot be cancelled. Use a refund or credit note for a service problem.');

  const today = isoToday(db);
  const date = cancel_date || today;
  if (!isIsoDate(date)) throw new Error('Cancellation date must be a valid date.');
  if (date > today) throw new Error('The cancellation date cannot be in the future.');
  const departure = booking.departure_date ? String(booking.departure_date).slice(0, 10) : null;
  const daysBefore = departure ? daysBetween(date, departure) : null;

  const warnings = [];
  if (daysBefore === null) warnings.push('This booking has no departure date, so the policies cannot be applied. Enter the charges by hand.');
  else if (daysBefore < 0) warnings.push(`The departure date (${departure}) has already passed; the strictest tier is used.`);

  const lines = [];
  const tiersBySupplier = new Map();
  for (const lt of LINE_TABLES) {
    const rows = db.prepare(
      `SELECT id, ${lt.label} AS label, supplier_id, COALESCE(cost, 0) AS cost, COALESCE(selling_price, 0) AS selling FROM ${lt.table}
       WHERE booking_id = ? AND COALESCE(status, '') <> 'Cancelled'`
    ).all(booking.id);
    for (const r of rows) {
      if (!r.supplier_id && !(r.cost > 0)) continue;
      let tiers = [];
      let supplierName = null;
      if (r.supplier_id) {
        if (!tiersBySupplier.has(r.supplier_id)) tiersBySupplier.set(r.supplier_id, getPolicy(r.supplier_id));
        tiers = tiersBySupplier.get(r.supplier_id);
        supplierName = (db.prepare('SELECT name FROM suppliers WHERE id = ?').get(r.supplier_id) || {}).name || null;
      }
      const tier = pickTier(tiers, daysBefore);
      const fee = feeFor(tier, r.cost);
      lines.push({
        line_type: lt.type, line_id: r.id, label: r.label, supplier_id: r.supplier_id || null, supplier_name: supplierName,
        cost: money.round2(r.cost), selling: money.round2(r.selling),
        no_policy: !!r.supplier_id && tiers.length === 0, rule: describeTier(tier),
        supplier_charge: fee, supplier_refund: r.supplier_id ? money.round2(r.cost - fee) : 0
      });
    }
  }
  for (const l of lines) if (l.no_policy) warnings.push(`${l.supplier_name || 'A supplier'} has no cancellation policy saved, so no supplier charge was worked out for ${l.line_type} "${l.label}".`);

  const agencyTier = pickTier(getPolicy(null), daysBefore);
  const total = money.round2(booking.total_price);
  const agencyFee = feeFor(agencyTier, total);
  if (!getPolicy(null).length) warnings.push('No agency cancellation charge is set up, so the agency fee is 0. Add one under "Cancellation charges" if you charge a fee.');

  const supplierCharge = money.round2(lines.reduce((s, l) => s + l.supplier_charge, 0));
  const supplierRefund = money.round2(lines.reduce((s, l) => s + l.supplier_refund, 0));
  const paid = bookingPaidSync.received(db, booking.id);
  const customerCharge = money.round2(supplierCharge + agencyFee);
  const suggestedRefund = money.round2(Math.max(paid - customerCharge, 0));
  return {
    supports_deferred_refund: true, supports_partial_refund: true,
    booking: { id: booking.id, booking_code: booking.booking_code, customer_id: booking.customer_id, customer_name: booking.customer_name, status: booking.status, departure_date: departure, total_price: total },
    cancel_date: date, days_before_departure: daysBefore, paid_amount: paid,
    lines, supplier_charge_total: supplierCharge, supplier_refund_expected: supplierRefund,
    agency_fee: agencyFee, agency_rule: describeTier(agencyTier),
    customer_charge: customerCharge, suggested_refund: suggestedRefund,
    amount_due_from_customer: money.round2(Math.max(customerCharge - paid, 0)),
    warnings
  };
}

// ---------------------------------------------------------------- applying
function num(v, name, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number, 0 or more.`);
  return money.round2(n);
}

/**
 * payload: { cancel_date, reason, agency_fee?, supplier_charge_total?, pass_supplier_charges? (default true),
 *            refund_amount?, create_refund? (default true when there is a refund), refund_method, account_type, account_id, notes }
 * opts.refundGate(refundPayload): returns a "held" object when the refund must wait for approval (the booking is still cancelled).
 */
/** Fees typed lower than the saved policy asks for. Returns [] when nothing is waived; used to decide whether approval is needed and to record the waiver. */
function assessWaivers(bookingId, payload = {}, canPay = true) {
  const p = preview(bookingId, { cancel_date: payload.cancel_date || null });
  const out = [];
  const agency = num(payload.agency_fee, 'Agency fee', p.agency_fee);
  const supplier = num(payload.supplier_charge_total, 'Supplier charges', p.supplier_charge_total);
  const charge=money.round2(agency+(payload.pass_supplier_charges===undefined||payload.pass_supplier_charges?supplier:0));
  if(payload.create_refund!==false && !payload.defer_refund && num(payload.refund_amount,'Refund',Math.max(0,money.sub(p.paid_amount,charge)))>0){
    if(!canPay)throw Error('Refund creation permission required. Choose Pay later to keep the refund due.');
    const table=payload.account_type==='Cash'?'cash_accounts':'bank_accounts';
    if(!['Cash','Bank'].includes(payload.account_type)||!Number(payload.account_id)||!getDb().prepare("SELECT id FROM "+table+" WHERE id=? AND status='Active'").get(payload.account_id))
      throw Error('Select an active Cash or Bank account for this refund or choose Pay later.');
  }
  if (agency < p.agency_fee - 0.004) out.push({ fee_kind: 'Agency', original_fee: p.agency_fee, waived_amount: money.round2(p.agency_fee - agency), final_fee: agency });
  if (supplier < p.supplier_charge_total - 0.004) out.push({ fee_kind: 'Supplier', original_fee: p.supplier_charge_total, waived_amount: money.round2(p.supplier_charge_total - supplier), final_fee: supplier });
  return out;
}

function cancel(bookingId, payload = {}, opts = {}) {
  const db = getDb();
  if(db.prepare('SELECT id FROM ticket_returns WHERE booking_id=?').get(bookingId))throw Error('This booking has passenger ticket returns. Cancel remaining tickets individually to avoid duplicate refunds.');
  const p = preview(bookingId, { cancel_date: payload.cancel_date || null });
  const reason = String(payload.reason || '').trim();
  if (!reason) throw new Error('Enter the reason for cancelling.');

  const waivers = assessWaivers(bookingId, payload);
  const waiverReason = String(payload.waiver_reason || '').trim();
  if (waivers.length && !waiverReason) throw new Error('A fee lower than the saved charges is a waiver: enter the reason for waiving / reducing it.');
  const agencyFee = num(payload.agency_fee, 'Agency fee', p.agency_fee);
  const supplierCharge = num(payload.supplier_charge_total, 'Supplier charges', p.supplier_charge_total);
  const pass = payload.pass_supplier_charges === undefined ? true : !!payload.pass_supplier_charges;
  const customerCharge = money.round2(agencyFee + (pass ? supplierCharge : 0));
  const defaultRefund = money.round2(Math.max(p.paid_amount - customerCharge, 0));
  const refundAmount = payload.create_refund === false ? 0 : num(payload.refund_amount, 'Refund', defaultRefund);
  if (refundAmount > p.paid_amount + 0.005) throw new Error(`The refund (${refundAmount}) is more than the customer has paid (${p.paid_amount}).`);
  const due = money.round2(Math.max(customerCharge - (p.paid_amount - refundAmount), 0));
  const wantRefund = refundAmount > 0 && payload.create_refund !== false;

  const partial=payload.first_payout!=null;
  const first=partial?Number(payload.first_payout):refundAmount;
  const ref=String(payload.payout_reference||'').trim();
  if(partial){
    if(!wantRefund||payload.defer_refund||!(first>0&&first<refundAmount)||money.round2(first)!==first)throw Error('Pay part now requires a positive amount below the total refund.');
    if(!ref||ref.length>120)throw Error('Enter a unique payout reference.');
    const table=payload.account_type==='Cash'?'cash_accounts':'bank_accounts';
    if(!['Cash','Bank'].includes(payload.account_type)||!db.prepare("SELECT id FROM "+table+" WHERE id=? AND status='Active'").get(payload.account_id||null))throw Error('Choose an active cash or bank account.');
  }
  let result = null;
  const tx = db.transaction(() => {
    require('./periodLockService').assertOpen(p.cancel_date,'Booking cancellation');
    const row = db.prepare('SELECT * FROM bookings WHERE id = ? FOR UPDATE').get(p.booking.id);
    if(row.status==='Cancelled'||bookingPaidSync.received(db,row.id)!==p.paid_amount)throw Error('Booking changed. Refresh and check the refund again.');
    // Same path as editing the booking, so seats are released and commissions re-synced.
    require('./bookingService').update(row.id, {
      customer_id: row.customer_id, booking_type: row.booking_type, reference_id: row.reference_id, destination: row.destination,
      departure_date: row.departure_date, return_date: row.return_date, number_of_passengers: row.number_of_passengers,
      total_price: row.total_price, paid_amount: row.paid_amount, status: 'Cancelled', notes: row.notes,
      agent_id: row.agent_id, group_type: row.group_type, group_id: row.group_id
    });

    let refundId = null;
    let pending = 0;
    if (wantRefund && !payload.defer_refund) {
      assertCompatible(payload.account_type,payload.refund_method);
      const refundPayload = {
        customer_id: row.customer_id, booking_id: row.id, refund_amount: first, reference:ref||undefined, refund_date: p.cancel_date,
        payment_method: (!partial && payload.refund_method) || accountMethod(payload.account_type), account_type: payload.account_type || null, account_id: payload.account_id || null,
        reason: `Cancellation of ${p.booking.booking_code}: ${reason}`, notes: `Booking ${p.booking.booking_code} cancelled`, staff_id: opts.userId || null
      };
      const held = opts.refundGate ? opts.refundGate(refundPayload) : null;
      if (held) pending = 1;
      else refundId = require('./refundService').create(refundPayload).id;
      result = { held: held || null };
    }

    const info = db.prepare(
      `INSERT INTO booking_cancellations (booking_id, cancel_date, reason, days_before_departure, booking_total, paid_amount, supplier_charge_total, supplier_refund_expected,
         agency_fee, customer_charge, refund_amount, amount_due_from_customer, refund_id, refund_pending_approval, lines_json, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(row.id, p.cancel_date, reason, p.days_before_departure, p.booking.total_price, p.paid_amount, supplierCharge, p.supplier_refund_expected,
      agencyFee, customerCharge, wantRefund ? refundAmount : 0, due, partial?null:refundId, pending, JSON.stringify(p.lines), payload.notes || null, opts.userId || null);
    db.prepare("INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Booking Cancelled', 'booking', ?, ?)")
      .run(row.id, `Booking ${p.booking.booking_code} cancelled (${reason}). Kept from customer ${customerCharge}, refund ${wantRefund ? refundAmount : 0}, supplier charges ${supplierCharge}.`);
    if(refundId)db.prepare('UPDATE refunds SET cancellation_id=? WHERE id=?').run(info.lastInsertRowid,refundId);
    result = { ...(result || {}), id: info.lastInsertRowid, refund_id: refundId, refund_pending_approval: !!pending };
    // The invoice stops counting as a live sale / receivable (waits when the refund is held for approval - see settleInvoices).
    result.credited = settleInvoices(db, row.id, { userId: opts.userId || null }).credited || 0;
    db.prepare('UPDATE booking_cancellations SET accrue_returns=true, previous_status = ? WHERE id = ?').run(row.status, info.lastInsertRowid);
    for (const w of waivers) {
      db.prepare(`INSERT INTO cancellation_fee_waivers (cancellation_id, booking_id, fee_kind, original_fee, waived_amount, final_fee, reason, requested_by, approved_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(info.lastInsertRowid, row.id, w.fee_kind, w.original_fee, w.waived_amount, w.final_fee, waiverReason, opts.requestedBy || opts.userId || null, opts.approvedBy || opts.userId || null);
      db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Cancellation Fee Waived', 'booking', ?, ?)")
        .run(opts.userId || null, row.id, `${w.fee_kind} fee ${w.original_fee} -> ${w.final_fee} (waived ${w.waived_amount}): ${waiverReason}`);
    }
    // The supplier bills of this booking fall to the supplier's own cancellation charge; its other Travel Operations entries are cancelled too.
    result.supplier = settleSupplierBills(db, row.id, info.lastInsertRowid, p.lines, supplierCharge, { userId: opts.userId || null });
    // the lines were cancelled by the status change above (bookingService.update); tie them to this cancellation record
    db.prepare('UPDATE cancelled_service_lines SET cancellation_id = ? WHERE booking_id = ? AND cancellation_id IS NULL AND restored_at IS NULL').run(info.lastInsertRowid, row.id);
    result.lines_cancelled = db.prepare('SELECT COUNT(*) c FROM cancelled_service_lines WHERE cancellation_id = ?').get(info.lastInsertRowid).c;
  });
  tx();
  return { success: true, cancellation_id: result.id, first_paid:result.refund_id?first:0, refund_deferred: !!(wantRefund&&(payload.defer_refund||partial)), refund_id: result.refund_id, refund_pending_approval: result.refund_pending_approval, held: result.held || null,
    customer_charge: customerCharge, refund_amount: wantRefund ? refundAmount : 0, amount_due_from_customer: due, supplier_charge_total: supplierCharge, invoice_credited: result.credited,
    supplier_bills_reduced: result.supplier ? result.supplier.credited : 0, supplier_refund_receivable: result.supplier ? result.supplier.receivable : [], service_lines_cancelled: result.lines_cancelled };
}


// ---------------------------------------------------------------- invoices follow the cancellation
const activeRecord = (db, bookingId) => db.prepare(
  "SELECT * FROM booking_cancellations WHERE booking_id = ? AND COALESCE(status, 'Active') = 'Active' ORDER BY id DESC LIMIT 1"
).get(bookingId);

const activeCredits = (db, bookingId) => db.prepare(
  `SELECT l.id AS link_id, n.id AS note_id, n.note_number, n.amount FROM cancellation_credit_notes l JOIN credit_notes n ON n.id = l.credit_note_id
    WHERE l.booking_id = ? AND l.party_type = 'customer' AND n.status = 'Active' ORDER BY l.id`
).all(bookingId);

/**
 * A cancelled booking's invoice must stop being a live sale and a live receivable. Cancelling only changed the booking's status, so
 * the invoice kept its full total: Sales, Profit, Outstanding, Aging and the customer ledger all still counted the whole booking
 * (and a refund made the invoice look even MORE unpaid). The normal credit note is the existing, ledger- and GL-aware way to reduce
 * an invoice, so it is used here: whatever the customer still "owes" on the invoice, except what the cancellation charges say they
 * really owe (amount_due_from_customer), is credited. What the agency keeps (fees, supplier charges passed on, money not refunded)
 * stays as sales.
 *
 * Safe to call again: nothing is credited twice, and nothing is credited while a refund is still waiting for approval (the refund
 * must reach the invoice first, or it would re-open what was just credited). Runs inside the caller's transaction.
 */
function settleInvoices(db, bookingId, { userId = null } = {}) {
  const rec = activeRecord(db, bookingId);
  if (rec && rec.refund_amount > 0 && !rec.refund_id) return { credited: 0, skipped: 'refund outstanding' };
  if (activeCredits(db, bookingId).length) return { credited: 0, skipped: 'already credited' };
  const booking = db.prepare('SELECT id, booking_code, status FROM bookings WHERE id = ?').get(bookingId);
  if (!booking || booking.status !== 'Cancelled') return { credited: 0, skipped: 'not cancelled' };

  const invoices = db.prepare(
    "SELECT id, invoice_number, remaining_amount FROM invoices WHERE booking_id = ? AND status <> 'Cancelled' AND remaining_amount > 0.004 ORDER BY invoice_date, id"
  ).all(bookingId);
  const open = money.round2(invoices.reduce((a, i) => a + i.remaining_amount, 0));
  const due = rec ? money.round2(rec.amount_due_from_customer) : 0;
  let left = money.round2(Math.max(open - due, 0));
  if (left <= 0) return { credited: 0, skipped: 'nothing to credit' };

  const creditNotes = require('./creditNoteService');
  const date = rec ? rec.cancel_date : db.prepare("SELECT date('now') AS d").get().d;
  let credited = 0;
  for (const inv of invoices) {
    if (left <= 0) break;
    const take = money.round2(Math.min(inv.remaining_amount, left));
    if (take <= 0) continue;
    const note = creditNotes.createCustomerCredit({ invoice_id: inv.id, amount: take, note_date: date, reason: `Booking ${booking.booking_code} cancelled` }, userId,true);
    db.prepare('INSERT INTO cancellation_credit_notes (booking_id, cancellation_id, credit_note_id) VALUES (?, ?, ?)').run(bookingId, rec ? rec.id : null, note.id);
    bookingPaidSync.apply(db, bookingId, -take); // a credit note settles the invoice but is not money received: the booking keeps showing what was really paid
    left = money.sub(left, take); credited = money.add(credited, take);
  }
  db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Cancelled Booking Invoice Credited', 'booking', ?, ?)")
    .run(userId, bookingId, `Booking ${booking.booking_code}: ${credited} credited off its invoice(s); ${due} stays due from the customer as cancellation charges.`);
  return { credited, due };
}

/** Called after ANY refund is saved: a refund that was waiting for approval has now reached the invoice, so the credit can follow. Never throws. */
function afterRefund(db, bookingId, refundId, userId = null) {
  if (!bookingId) return;
  const open = activeRecord(db, bookingId);
  if(open && open.refund_amount>0 && (!open.refund_pending_approval||open.accrue_returns) && !open.refund_id){
    const paid=db.prepare('SELECT COALESCE(SUM(refund_amount),0) AS n FROM refunds WHERE cancellation_id=?').get(open.id).n;
    if(money.gt(open.refund_amount,paid)){
      db.prepare('UPDATE booking_cancellations SET refund_pending_approval=0 WHERE id=?').run(open.id);
      return;
    }
    // Only the last payout replaces the pending credit with the invoice credit note.
    db.prepare('UPDATE booking_cancellations SET refund_id = ?, refund_pending_approval=0 WHERE id = ?').run(refundId,open.id);
    settleInvoices(db,bookingId,{userId});
    return;
  }
  try {
    const rec = activeRecord(db, bookingId);
    if (!rec || !rec.refund_amount || rec.refund_id) return;
    db.prepare('UPDATE booking_cancellations SET refund_id = ?, refund_pending_approval = 0 WHERE id = ?').run(refundId, rec.id);
    settleInvoices(db, bookingId, { userId });
  } catch (e) {
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Cancelled Booking Invoice Credit Failed', 'booking', ?, ?)")
      .run(userId, bookingId, `The refund was saved but the invoice could not be credited yet: ${e.message}. Use Settings > data checks to finish it.`);
  }
}

/**
 * The booking is being moved OUT of Cancelled (the edit form's status, or a deliberate restore). Runs inside bookingService.update's
 * transaction, so a refusal changes nothing. The cancellation record is kept and marked Reversed; the credit notes that cleared the
 * invoice are voided (the invoice is a live receivable again). A refund already paid to the customer is NOT undone here - that money
 * really left - so the customer simply owes it again on the invoice, and the notice says so.
 */
function onRestore(db, bookingId, { userId = null, reason = null } = {}) {
  const pending = db.prepare(
    "SELECT id FROM approval_requests WHERE status = 'Pending' AND action = 'refund_create' AND json_extract(payload, '$.booking_id') = ?"
  ).get(bookingId);
  if (pending) throw new Error(`A refund for this booking is still waiting for approval (request #${pending.id}). Approve or reject it first, then restore the booking.`);

  const rec = activeRecord(db, bookingId);
  if(rec?.accrue_returns)require('./periodLockService').assertOpen(rec.cancel_date,'Cancellation reversal');
  const credits = activeCredits(db, bookingId);
  const why = String(reason || '').trim() || 'Booking status changed from Cancelled';
  const creditNotes = credits.length ? require('./creditNoteService') : null;
  for (const c of credits) {
    bookingPaidSync.apply(db, bookingId, c.amount); // undo the offset made when it was issued; voiding the note then takes it off again
    creditNotes.voidNote(c.note_id, { reason: `Booking restored: ${why}`, userId, restoring: true });
  }
  const received = db.prepare("SELECT COUNT(*) c FROM supplier_refund_receipts r JOIN supplier_cancellation_settlements s ON s.id = r.settlement_id WHERE s.booking_id = ? AND s.status <> 'Reversed' AND r.status = 'Active'").get(bookingId).c;
  if (received) throw new Error('A supplier has already returned money for this cancellation. Void that supplier refund receipt first (Cancellations > Supplier settlements), then restore the booking.');
  db.prepare("UPDATE supplier_cancellation_settlements SET status = 'Reversed', updated_at = datetime('now') WHERE booking_id = ? AND status <> 'Reversed'").run(bookingId);
  const supplierCredits = activeSupplierCredits(db, bookingId);
  if (supplierCredits.length) {
    const cn = require('./creditNoteService');
    for (const c of supplierCredits) cn.voidNote(c.note_id, { reason: `Booking restored: ${why}`, userId, restoring: true });
  }
  const linesRestored = restoreServiceLines(db, bookingId);
  if (rec) db.prepare("UPDATE booking_cancellations SET status = 'Reversed', reversed_at = datetime('now'), reversed_by = ?, reverse_reason = ? WHERE id = ?").run(userId, why, rec.id);

  const refunded = rec && db.prepare('SELECT SUM(refund_amount) AS refund_amount FROM refunds WHERE cancellation_id=?').get(rec.id);
  const notice = refunded?.refund_amount
    ? `A refund of ${refunded.refund_amount} was already paid to the customer for this cancellation. It stays on record; the customer now owes that amount again on the invoice.`
    : null;
  if (rec || credits.length || supplierCredits.length) {
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Booking Cancellation Reversed', 'booking', ?, ?)")
      .run(userId, bookingId, `Cancellation #${rec ? rec.id : '-'} reversed (${why}). ${credits.length} customer and ${supplierCredits.length} supplier credit note(s) voided, ${linesRestored} service entries restored.${notice ? ' ' + notice : ''}`);
  }
  return { reversed: !!rec, creditsVoided: credits.length + supplierCredits.length, linesRestored, notice };
}

/**
 * The controlled way back from a cancellation made by mistake. Only the handler lets an Admin in; this enforces the rest:
 *  - a reason is mandatory and is kept on the (preserved) cancellation record and in the audit log,
 *  - everything the cancellation did is undone through reversal entries (credit notes voided, service entries restored) - nothing is deleted,
 *  - a supplier refund already received, or a customer refund still waiting for approval, stops it until that is dealt with (onRestore),
 *  - the booking goes back to the status it had before the cancellation.
 * A refund already paid to the customer is NOT undone (that money left): the invoice simply shows what the customer owes again.
 */
function reverse(bookingId, { reason, userId = null } = {}) {
  const db = getDb();
  const why = String(reason || '').trim();
  if (!why) throw new Error('Enter the reason for reversing this cancellation.');
  const row = db.prepare('SELECT * FROM bookings WHERE id = ?').get(Number(bookingId));
  if (!row) throw new Error('Booking not found.');
  if (row.status !== 'Cancelled') throw new Error('This booking is not cancelled.');
  const rec = db.prepare("SELECT * FROM booking_cancellations WHERE booking_id = ? AND COALESCE(status, 'Active') = 'Active' ORDER BY id DESC").get(row.id);
  const back = rec && rec.previous_status && rec.previous_status !== 'Cancelled' ? rec.previous_status : 'Confirmed';
  const out = require('./bookingService').update(row.id, { ...row, status: back, restore_reason: why, restored_by: userId });
  return { success: true, status: back, ...(out && out.notice ? { notice: out.notice } : {}) };
}

/** Is there a live (not reversed) credit from a cancellation on this booking? Used to stop voiding a refund underneath it. */
const hasActiveCredit = (db, bookingId) => !!bookingId && activeCredits(db, bookingId).length > 0;


// ---------------------------------------------------------------- supplier bills follow the cancellation
const activeSupplierCredits = (db, bookingId) => db.prepare(
  `SELECT l.id AS link_id, n.id AS note_id, n.amount FROM cancellation_credit_notes l JOIN credit_notes n ON n.id = l.credit_note_id
    WHERE l.booking_id = ? AND l.party_type = 'supplier' AND n.status = 'Active' ORDER BY l.id`
).all(bookingId);

/**
 * A cancelled booking's supplier bills must stop counting as that booking's cost, except for what the supplier really charges for the
 * cancellation. Same existing tool as the customer side: a supplier credit note (ledger, General Ledger and profit already follow it).
 * Only the UNPAID part of a bill can be credited; if the agency already paid the supplier, the rest is money the supplier owes back -
 * it is returned in `receivable` and nothing is booked as received until it really is.
 * A hand-typed supplier charge total is shared between suppliers in the proportion of their own policy charges (or of their bills).
 */
function settleSupplierBills(db, bookingId, cancellationId, lines, feeTotal, { userId = null } = {}) {
  if (activeSupplierCredits(db, bookingId).length) return { credited: 0, receivable: [], skipped: 'already credited' };
  // A pre-existing supplier credit reduces cost without paying the supplier.
  const bills = db.prepare(`SELECT b.id, b.supplier_id, b.remaining_amount,
      b.total - COALESCE((SELECT SUM(n.amount) FROM credit_notes n WHERE n.supplier_invoice_id = b.id
        AND n.party_type = 'supplier' AND n.note_type = 'Credit' AND n.status = 'Active'), 0) AS total
    FROM supplier_invoices b WHERE b.booking_id = ? AND b.total > 0 ORDER BY b.id`)
    .all(bookingId).filter(b => b.total > 0);
  if (!bills.length) return { credited: 0, receivable: [] };
  const rec = db.prepare('SELECT cancel_date FROM booking_cancellations WHERE id = ?').get(cancellationId);
  const creditNotes = require('./creditNoteService');
  const bySupplier = new Map();
  for (const b of bills) { if (!bySupplier.has(b.supplier_id)) bySupplier.set(b.supplier_id, []); bySupplier.get(b.supplier_id).push(b); }
  const own = new Map();
  for (const l of lines || []) if (l.supplier_id) own.set(l.supplier_id, money.round2((own.get(l.supplier_id) || 0) + (l.supplier_charge || 0)));
  const ownTotal = money.round2([...own.values()].reduce((a, b) => a + b, 0));
  const billTotal = money.round2(bills.reduce((a, b) => a + b.total, 0));
  let credited = 0; const receivable = [];
  for (const [supplierId, list] of bySupplier) {
    const supBills = money.round2(list.reduce((a, b) => a + b.total, 0));
    const share = ownTotal > 0 ? (own.get(supplierId) || 0) / ownTotal : supBills / billTotal;
    const fee = Math.min(money.round2(feeTotal * share), supBills);
    let toCredit = money.round2(supBills - fee);
    const paidToSupplier = money.round2(list.reduce((a, b) => a + (b.total - b.remaining_amount), 0));
    let creditedHere = 0;
    for (const b of list) {
      if (toCredit <= 0) break;
      const amt = money.round2(Math.min(b.remaining_amount, toCredit));
      if (amt <= 0) continue;
      const note = creditNotes.createSupplierCredit({ supplier_invoice_id: b.id, amount: amt, note_date: rec.cancel_date, reason: `Booking cancelled: bill reduced to the supplier's cancellation charge` }, userId);
      db.prepare("INSERT INTO cancellation_credit_notes (booking_id, cancellation_id, credit_note_id, party_type) VALUES (?, ?, ?, 'supplier')").run(bookingId, cancellationId, note.id);
      toCredit = money.sub(toCredit, amt); credited = money.add(credited, amt); creditedHere = money.add(creditedHere, amt);
    }
    if (toCredit > 0) receivable.push({ supplier_id: supplierId, amount: toCredit });
    db.prepare(`INSERT OR IGNORE INTO supplier_cancellation_settlements (cancellation_id, booking_id, supplier_id, original_payable, paid_to_supplier, supplier_charge, credited, refund_due, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(cancellationId, bookingId, supplierId, supBills, paidToSupplier, fee, creditedHere, Math.max(toCredit, 0), toCredit > 0 ? 'Pending' : 'Settled');
  }
  db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, 'Cancelled Booking Supplier Bills Credited', 'booking', ?, ?)")
    .run(userId, bookingId, `${credited} credited off supplier bill(s). ${receivable.length ? 'Already paid to suppliers, still to come back: ' + receivable.map((r) => `supplier #${r.supplier_id} ${r.amount}`).join(', ') + '.' : ''}`);
  return { credited, receivable };
}

// ---------------------------------------------------------------- Travel Operations follow the cancellation
// Service lines that carry a status (tasks, follow-ups and deadlines are already cancelled by workflowAutomation, which leaves hand-made ones alone). Only entries still live are touched
// (a line already Completed/Cancelled/Void is left as it is), and the old status is kept so a restore is exact.
const OPS_TABLES = [
  { table: 'flights', skip: ['Cancelled', 'Void', 'Refunded', 'Completed'] },
  { table: 'hotels', skip: ['Cancelled', 'Completed', 'Checked Out'] },
  { table: 'visa_applications', skip: ['Cancelled', 'Rejected', 'Approved', 'Completed'] },
  { table: 'transportation', skip: ['Cancelled', 'Completed'] },
  { table: 'other_services', skip: ['Cancelled', 'Completed'] }
];
const tableHas = (db, table, col) => { try { return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col); } catch (e) { return false; } };

function cancelServiceLines(db, bookingId, cancellationId = null) {
  require('./planStore').release(db,bookingId)
  let n = 0;
  for (const t of OPS_TABLES) {
    if (!tableHas(db, t.table, 'status') || !tableHas(db, t.table, 'booking_id')) continue;
    const rows = db.prepare(`SELECT id, status FROM ${t.table} WHERE booking_id = ?`).all(bookingId).filter((r) => !t.skip.includes(r.status));
    for (const r of rows) {
      db.prepare('INSERT INTO cancelled_service_lines (booking_id, cancellation_id, line_table, line_id, previous_status) VALUES (?, ?, ?, ?, ?)').run(bookingId, cancellationId, t.table, r.id, r.status);
      db.prepare(`UPDATE ${t.table} SET status = 'Cancelled' WHERE id = ?`).run(r.id);
      n += 1;
    }
  }
  return n;
}

function restoreServiceLines(db, bookingId) {
  let n = 0;
  for (const r of db.prepare('SELECT * FROM cancelled_service_lines WHERE booking_id = ? AND restored_at IS NULL').all(bookingId)) {
    const cur = OPS_TABLES.some((t) => t.table === r.line_table) ? db.prepare(`SELECT status FROM ${r.line_table} WHERE id = ?`).get(r.line_id) : null;
    if (cur && cur.status === 'Cancelled') { db.prepare(`UPDATE ${r.line_table} SET status = ? WHERE id = ?`).run(r.previous_status || 'Pending', r.line_id); n += 1; }
    db.prepare("UPDATE cancelled_service_lines SET restored_at = datetime('now') WHERE id = ?").run(r.id);
  }
  return n;
}

function history(bookingId) {
  return getDb().prepare('SELECT * FROM booking_cancellations WHERE booking_id = ? ORDER BY id DESC').all(Number(bookingId))
    .map((r) => ({ ...r, lines: r.lines_json ? JSON.parse(r.lines_json) : [],
      waivers: getDb().prepare('SELECT w.*, u.full_name AS approved_by_name FROM cancellation_fee_waivers w LEFT JOIN users u ON u.id = w.approved_by WHERE w.cancellation_id = ? ORDER BY w.id').all(r.id) }));
}

// Caller owns the transaction and has locked the cancellation and selected refund.
// Replace only its final customer credit with the pending credit. Never undo
// supplier settlements, service cancellations, other payouts or the booking.
function reopenCancellationRefund(db,cancel,refund,{reason,userId}){
  require('./periodLockService').assertOpen(cancel.cancel_date,'Cancellation credit');
  const paid=db.prepare('SELECT SUM(refund_amount) AS n FROM refunds WHERE cancellation_id=?').get(cancel.id).n;
  if(cancel.booking_id!==refund.booking_id || !refund.payment_id || !money.eq(paid,cancel.refund_amount))
    throw Error('The linked refund amounts do not reconcile. Check the cancellation before voiding.');
  const notes=db.prepare(`SELECT n.id,n.amount FROM credit_notes n
    JOIN cancellation_credit_notes l ON l.credit_note_id=n.id
    WHERE l.cancellation_id=? AND l.booking_id=? AND l.party_type='customer'
      AND n.party_type='customer' AND n.status='Active' ORDER BY n.id FOR UPDATE OF n`).all(cancel.id,cancel.booking_id);
  for(const note of notes){
    bookingPaidSync.apply(db,cancel.booking_id,note.amount);
    require('./creditNoteService').voidNote(note.id,{
      restoring:true,payoutCorrection:true,userId,reason:'Correct cancellation payout PAY-'+String(refund.payment_id).padStart(5,'0')+' · '+reason
    });
  }
  db.prepare('UPDATE booking_cancellations SET refund_id=NULL, refund_pending_approval=0 WHERE id=?').run(cancel.id);
  db.prepare(`INSERT INTO audit_logs (user_id,action,record_type,record_id,description)
    VALUES (?, 'Cancellation payout reopened','booking',?,?)`).run(userId||null,cancel.booking_id,
      'Refund #'+refund.id+' · '+refund.refund_amount+' due again · '+reason);
}

module.exports = { reopenCancellationRefund, getPolicy, savePolicy, preview, assessWaivers, cancel, reverse, history, pickTier, feeFor, settleInvoices, settleSupplierBills, cancelServiceLines, restoreServiceLines, afterRefund, onRestore, hasActiveCredit };
