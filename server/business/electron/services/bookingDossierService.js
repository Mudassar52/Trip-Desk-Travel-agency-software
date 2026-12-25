const { getDb } = require('../../src/database/db');
const { prep } = require('./stmtCache');


function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function requireBooking(db, id) {
  const b = prep(db, 'SELECT * FROM bookings WHERE id = ?').get(id);
  if (!b) throw new Error('Booking not found.');
  return b;
}

function header(bookingId) {
  const db = getDb();
  const b = requireBooking(db, bookingId);
  const customer = prep(db, 'SELECT id, full_name, phone, whatsapp, email, gender, nationality, cnic,emergency_contact,travel_band,passport_number, passport_expiry_date FROM customers WHERE id = ?').get(b.customer_id);
  let packageSnapshot = null;
  if (b.package_snapshot) {
    try { packageSnapshot = JSON.parse(b.package_snapshot); } catch (_) { packageSnapshot = null; }
  }
  return {
    id: b.id, booking_code: b.booking_code, booking_type: b.booking_type, status: b.status,
    booking_date: b.booking_date, departure_date: b.departure_date, return_date: b.return_date,
    destination: b.destination || null, number_of_passengers: b.number_of_passengers || null,
    total_price: round2(b.total_price), currency: b.currency || packageSnapshot?.currency || 'PKR',
    notes: b.notes || null, package_id: b.package_id || null, package_snapshot: packageSnapshot, local_documents: !require('./travelRules')(b).passport,
    customer
  };
}

/** Everyone entered as travelling on this booking: the lead (from the customer record, relationship Self) when they travel, plus the other travellers. */
function travellers(bookingId) {
  const db = getDb();
  requireBooking(db, bookingId);
  return require('./bookingMembers').passengersOf(db, bookingId).sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
}

function flights(bookingId) {
  const db = getDb();
  return prep(db, 
    `SELECT f.*, s.name AS supplier_name FROM flights f LEFT JOIN suppliers s ON s.id = f.supplier_id
     WHERE f.booking_id = ? ORDER BY f.departure_date`
  ).all(bookingId).map((r) => ({ ...r, cost: round2(r.cost), selling_price: round2(r.selling_price), profit: round2((r.selling_price || 0) - (r.cost || 0)) }));
}

function hotels(bookingId) {
  const db = getDb();
  return prep(db, 
    `SELECT h.*, s.name AS supplier_name FROM hotels h LEFT JOIN suppliers s ON s.id = h.supplier_id
     WHERE h.booking_id = ? ORDER BY h.check_in`
  ).all(bookingId).map((r) => ({ ...r, cost: round2(r.cost), selling_price: round2(r.selling_price), profit: round2((r.selling_price || 0) - (r.cost || 0)) }));
}

function visa(bookingId) {
  const db = getDb();
  return prep(db, 
    `SELECT v.*, s.name AS supplier_name FROM visa_applications v LEFT JOIN suppliers s ON s.id = v.supplier_id
     WHERE v.booking_id = ? ORDER BY v.created_at`
  ).all(bookingId).map((r) => ({ ...r, cost: round2(r.cost), selling_price: round2(r.selling_price), profit: round2((r.selling_price || 0) - (r.cost || 0)) }));
}

function transport(bookingId) {
  const db = getDb();
  return prep(db, 
    `SELECT t.*, s.name AS supplier_name FROM transportation t LEFT JOIN suppliers s ON s.id = t.supplier_id
     WHERE t.booking_id = ? ORDER BY t.pickup_date`
  ).all(bookingId).map((r) => ({ ...r, cost: round2(r.cost), selling_price: round2(r.selling_price), profit: round2((r.selling_price || 0) - (r.cost || 0)) }));
}

/** Ziyarat + all other non-core services on this booking. */
function ziyarat(bookingId) {
  const db = getDb();
  return prep(db, 
    `SELECT o.*, s.name AS supplier_name FROM other_services o LEFT JOIN suppliers s ON s.id = o.supplier_id
     WHERE o.booking_id = ? ORDER BY o.service_date`
  ).all(bookingId).map((r) => ({ ...r, cost: round2(r.cost), selling_price: round2(r.selling_price), profit: round2((r.selling_price || 0) - (r.cost || 0)) }));
}

/** Suppliers directory: one row per supplier touching this booking, with their service lines. */
function suppliers(bookingId) {
  const db = getDb();
  const rows = prep(db, 
    `SELECT s.id, s.supplier_code, s.name, s.service_type, s.phone, s.email,
       (SELECT COUNT(*) FROM (
          SELECT booking_id, supplier_id FROM flights WHERE booking_id = @b
          UNION ALL SELECT booking_id, supplier_id FROM hotels WHERE booking_id = @b
          UNION ALL SELECT booking_id, supplier_id FROM visa_applications WHERE booking_id = @b
          UNION ALL SELECT booking_id, supplier_id FROM transportation WHERE booking_id = @b
          UNION ALL SELECT booking_id, supplier_id FROM other_services WHERE booking_id = @b
        ) z WHERE z.supplier_id = s.id) AS service_count
     FROM suppliers s
     WHERE s.id IN (
       SELECT supplier_id FROM flights WHERE booking_id = @b AND supplier_id IS NOT NULL
       UNION SELECT supplier_id FROM hotels WHERE booking_id = @b AND supplier_id IS NOT NULL
       UNION SELECT supplier_id FROM visa_applications WHERE booking_id = @b AND supplier_id IS NOT NULL
       UNION SELECT supplier_id FROM transportation WHERE booking_id = @b AND supplier_id IS NOT NULL
       UNION SELECT supplier_id FROM other_services WHERE booking_id = @b AND supplier_id IS NOT NULL
       UNION SELECT supplier_id FROM supplier_invoices WHERE booking_id = @b AND supplier_id IS NOT NULL
     )
     ORDER BY s.name`
  ).all({ b: bookingId });
  return rows;
}

function invoices(bookingId) {
  const db = getDb();
  return prep(db, 
    `SELECT i.id, i.invoice_number, i.invoice_date, i.total, i.paid_amount,
       GREATEST(i.remaining_amount-COALESCE(pc.pending,0),0) AS remaining_amount,
       CASE WHEN pc.pending>0 THEN 'Refund pending' ELSE i.status END AS status
     FROM invoices i LEFT JOIN LATERAL (
       SELECT SUM(amount) AS pending FROM pending_cancellation_credits WHERE invoice_id=i.id
     ) pc ON TRUE WHERE i.booking_id = ? ORDER BY i.invoice_date DESC`
  ).all(bookingId).map((r) => ({ ...r, total: round2(r.total), paid_amount: round2(r.paid_amount), remaining_amount: round2(r.remaining_amount) }));
}

function payments(bookingId) {
  const db = getDb();
  return prep(db, 
    `SELECT p.*, i.invoice_number FROM payments p LEFT JOIN invoices i ON i.id = p.invoice_id
     WHERE p.booking_id = @b OR p.invoice_id IN (SELECT id FROM invoices WHERE booking_id = @b)
     ORDER BY p.payment_date DESC`
  ).all({ b: bookingId }).map((r) => ({ ...r, amount: round2(r.amount) }));
}

/** Advances received against this booking (received vs used) - never double counted with payments. */
function advances(bookingId) {
  const db = getDb();
  const rows = prep(db, 
    `SELECT * FROM payments WHERE payment_type = 'Advance' AND (booking_id = ? OR invoice_id IN (SELECT id FROM invoices WHERE booking_id = ?)) ORDER BY payment_date DESC`
  ).all(bookingId, bookingId).map((r) => ({ ...r, amount: round2(r.amount) }));
  // Only this booking's share of a standalone advance belongs here.
  const allocated=prep(db,`SELECT aa.id,aa.payment_id,aa.invoice_id,aa.amount,p.reference,p.payment_date,p.payment_method
    FROM advance_applications aa JOIN payments p ON p.id=aa.payment_id JOIN invoices i ON i.id=aa.invoice_id
    WHERE i.booking_id=? AND p.booking_id IS NULL AND p.invoice_id IS NULL`).all(bookingId);
  for(const a of allocated)rows.push({...a,id:'applied-'+a.id,reference:a.reference||'Advance #'+a.payment_id});
  rows.sort((a,b)=>String(b.payment_date).localeCompare(String(a.payment_date)));
  const received = round2(rows.reduce((a, r) => a + r.amount, 0));
  const used = round2(rows.filter((r) => r.invoice_id || r.booking_id).reduce((a, r) => a + r.amount, 0));
  return { rows, received, used, remaining: round2(received - used) };
}

/** Outstanding = booking sale total minus real payments (net of refunds) received against it. */
function outstanding(bookingId) {
  const db = getDb();
  const b = requireBooking(db, bookingId);
  const paid = prep(db, 
    `SELECT COALESCE(SUM(CASE WHEN payment_type <> 'Refund' THEN amount ELSE -amount END),0) AS s
     FROM payments WHERE booking_id = ? OR invoice_id IN (SELECT id FROM invoices WHERE booking_id = ?)`
  ).get(bookingId, bookingId).s;
  const appliedAdvances = prep(db, 
    `SELECT COALESCE(SUM(aa.amount), 0) AS s FROM advance_applications aa JOIN payments p ON p.id = aa.payment_id
     WHERE p.booking_id IS NULL AND p.invoice_id IS NULL AND aa.invoice_id IN (SELECT id FROM invoices WHERE booking_id = ?)`
  ).get(bookingId).s;
  const received = paid + appliedAdvances;
  if(b.status==='Cancelled'){
    const cancel=db.prepare("SELECT customer_charge,refund_amount-COALESCE((SELECT SUM(r.refund_amount) FROM refunds r WHERE r.cancellation_id=c.id),0) AS refund_amount,refund_id FROM booking_cancellations c WHERE booking_id=? AND status='Active' ORDER BY id DESC LIMIT 1").get(bookingId);
    if(cancel)return {selling:cancel.customer_charge,paid:round2(received),cancelled:true,
      refund_due:cancel.refund_id?0:cancel.refund_amount,outstanding:round2(Math.max(0,cancel.customer_charge-received))};
  }
  // Credit notes reduce the balance but are never cash receipts.
  const credits=require('./bookingPaidSync').ordinaryCredits(db,bookingId);
  return { selling: round2(b.total_price), paid: round2(received), credits:round2(credits), outstanding: round2(b.total_price - received - credits) };
}

/** Supplier-side cost ledger for this booking only: invoices, payments, payable. */
function supplierCosts(bookingId) {
  const db = getDb();
  const invRows = prep(db, 
    `SELECT si.*, s.name AS supplier_name FROM supplier_invoices si JOIN suppliers s ON s.id = si.supplier_id
     WHERE si.booking_id = ? ORDER BY si.invoice_date DESC`
  ).all(bookingId).map((r) => ({ ...r, total: round2(r.total), paid_amount: round2(r.paid_amount), remaining_amount: round2(r.remaining_amount) }));
  const payRows = prep(db, 
    `SELECT sp.*, s.name AS supplier_name FROM supplier_payments sp JOIN suppliers s ON s.id = sp.supplier_id
     WHERE sp.booking_id = ? ORDER BY sp.payment_date DESC`
  ).all(bookingId).map((r) => ({ ...r, amount: round2(r.amount) }));
  const invoiced = round2(invRows.reduce((a, r) => a + r.total, 0));
  const paidOnInvoices = round2(invRows.reduce((a, r) => a + r.paid_amount, 0));
  const uninvoicedPayments = round2(payRows.filter((r) => !r.supplier_invoice_id).reduce((a, r) => a + r.amount, 0));
  const credits=db.prepare(`SELECT COALESCE(SUM(n.amount),0) AS amount FROM credit_notes n JOIN supplier_invoices i ON i.id=n.supplier_invoice_id
    WHERE i.booking_id=? AND n.status='Active' AND n.note_type='Credit'`).get(bookingId).amount;
  const returns=db.prepare(`SELECT COALESCE(SUM(refund_due-refund_received),0) AS recovery_due,COALESCE(SUM(refund_received),0) AS recovered
    FROM supplier_cancellation_settlements WHERE booking_id=? AND status<>'Reversed'`).get(bookingId);
  const paid = round2(paidOnInvoices + uninvoicedPayments-credits);
  const payable = round2(invRows.reduce((a, r) => a + r.remaining_amount, 0));
  return { invoices: invRows, payments: payRows, invoiced, paid, payable, ...returns, position: costPosition(bookingId) };
}


/**
 * What this booking costs, supplier by supplier, in the four states money really goes through:
 *   estimated   - the cost typed on the service rows assigned to that supplier (not cancelled);
 *   confirmed   - the part of it the supplier has actually confirmed (hotel confirmation number, flight PNR / ticket,
 *                 visa approved, other service confirmed, transport under way or done);
 *   invoiced    - what the supplier has billed us for this booking (payable = billed and still unpaid);
 *   paid        - what we have actually paid them (against invoices, plus advances tied to this booking).
 * "awaiting_invoice" is confirmed cost that has not been billed yet: money we already owe in practice.
 * recognised_cost is the figure profit should use: a supplier's real invoices once they exist, otherwise the estimate.
 * (The old rule used invoices for EVERYTHING as soon as any invoice existed, so one 80,000 hotel invoice made a
 * 250,000 cost look like 80,000 and the profit look 170,000 too high.) Services with no supplier assigned are presumed
 * covered only by invoices from suppliers that have no services assigned; any left over is still counted as an estimate.
 */
const COST_SOURCES = [
  { table: `(${require('./serviceCosts').ticketCosts}) ticket_costs`, live:'1 = 1', confirmed:"status = 'Issued'" },
  { table: 'flights', live: "COALESCE(status, '') <> 'Cancelled'", confirmed: "(COALESCE(NULLIF(pnr, ''), NULLIF(ticket_number, '')) IS NOT NULL)" },
  { table: 'hotels', live: "COALESCE(status, '') <> 'Cancelled'", confirmed: "(NULLIF(confirmation_number, '') IS NOT NULL)" },
  { table: 'visa_applications', live: '1 = 1', confirmed: "(status = 'Approved')" },
  { table: 'transportation', live: "COALESCE(status, '') <> 'Cancelled'", confirmed: "(status IN ('In Progress', 'Completed'))" },
  { table: 'other_services', live: "COALESCE(status, '') <> 'Cancelled'", confirmed: "(status IN ('Confirmed', 'Completed'))" }
];

function costPosition(bookingId) {
  const db = getDb();
  const b = requireBooking(db, bookingId);
  const cancelled = b.status === 'Cancelled';
  const bySupplier = new Map();
  const slot = (id) => {
    const key = id || 0;
    if (!bySupplier.has(key)) bySupplier.set(key, { supplier_id: id || null, estimated: 0, confirmed: 0, invoiced: 0, net: 0, paid_on_invoices: 0, remaining: 0, uninvoiced_paid: 0 });
    return bySupplier.get(key);
  };

  if (cancelled) {
    const fee = prep(db, `SELECT fee FROM (${require('./serviceCosts').penalties}) pc WHERE pc.booking_id=?`).get(bookingId);
    if (fee) slot(null).estimated = fee.fee;
  }
  if (!cancelled) {
    for (const src of COST_SOURCES) {
      const rows = prep(db, 
        `SELECT supplier_id, COALESCE(SUM(cost), 0) AS est, COALESCE(SUM(CASE WHEN ${src.confirmed} THEN cost ELSE 0 END), 0) AS conf
         FROM ${src.table} WHERE booking_id = ? AND ${src.live} GROUP BY supplier_id`
      ).all(bookingId);
      for (const r of rows) { const x = slot(r.supplier_id); x.estimated += r.est; x.confirmed += r.conf; }
    }
  }
  for (const r of prep(db, 
    `SELECT supplier_id, SUM(total) AS t, SUM(GREATEST(total-COALESCE(tax,0),0)) AS net, SUM(paid_amount) AS p, SUM(remaining_amount) AS r FROM supplier_invoices WHERE booking_id = ? GROUP BY supplier_id`
  ).all(bookingId)) { const x = slot(r.supplier_id); x.invoiced += r.t; x.net += r.net; x.paid_on_invoices += r.p; x.remaining += r.r; }
  for (const r of prep(db, 
    `SELECT supplier_id, SUM(amount) AS a FROM supplier_payments WHERE booking_id = ? AND supplier_invoice_id IS NULL GROUP BY supplier_id`
  ).all(bookingId)) slot(r.supplier_id).uninvoiced_paid += r.a;

  const names = new Map(prep(db, 'SELECT id, name FROM suppliers').all().map((x) => [x.id, x.name]));
  const unassigned = bySupplier.get(0) || { estimated: 0 };
  const pending = new Map(prep(db, `SELECT p.* FROM bookings bk CROSS JOIN LATERAL (
    WITH ${require('./serviceCosts').residualCTE}
    SELECT supplier_id, SUM(residual) AS cost FROM remaining GROUP BY supplier_id
  ) p WHERE bk.id=?`).all(bookingId).map(r=>[r.supplier_id,r.cost]));
  const unassignedLeft = cancelled ? unassigned.estimated : pending.get(null)||0;

  const suppliers = [...bySupplier.entries()].filter(([id]) => id !== 0).map(([id, x]) => {
    const invoiced = round2(x.invoiced);
    return {
      supplier_id: id, supplier_name: names.get(id) || `Supplier #${id}`,
      estimated: round2(x.estimated), confirmed: round2(x.confirmed), invoiced,
      paid: round2(x.paid_on_invoices + x.uninvoiced_paid), payable: round2(x.remaining),
      awaiting_invoice: round2(Math.min(x.confirmed,pending.get(id)||0)),
      recognised: round2(x.net+(pending.get(id)||0))
    };
  }).sort((a, c) => c.recognised - a.recognised);

  const sum = (key) => round2(suppliers.reduce((a, x) => a + x[key], 0));
  const recovered = prep(db, `SELECT ${require('./serviceCosts').recoveries} AS amt FROM bookings bk WHERE bk.id=?`).get(bookingId).amt;
  const recognisedCost = round2(sum('recognised') + unassignedLeft - recovered);
  return {
    suppliers,
    no_supplier_estimated: round2(unassignedLeft),
    totals: {
      estimated: round2(sum('estimated') + unassigned.estimated), confirmed: sum('confirmed'), invoiced: sum('invoiced'),
      paid: sum('paid'), payable: sum('payable'), awaiting_invoice: sum('awaiting_invoice'),
      owed_now: round2(sum('payable') + sum('awaiting_invoice'))
    },
    posted_cost: round2([...bySupplier.values()].reduce((n,r)=>n+r.net,0)-recovered),
    recognised_cost: recognisedCost
  };
}

/** Estimated service cost from the five booking-service tables (used when no supplier invoice exists). */
function estimatedServiceCost(bookingId) {
  const db = getDb();
  const sum = (table) => prep(db, `SELECT COALESCE(SUM(cost),0) AS s, COALESCE(SUM(selling_price),0) AS sp FROM ${table} WHERE booking_id = ?`).get(bookingId);
  const parts = ['flights', 'hotels', 'visa_applications', 'transportation', 'other_services'].map(sum);
  return {
    cost: round2(parts.reduce((a, p) => a + p.s, 0)),
    selling: round2(parts.reduce((a, p) => a + p.sp, 0))
  };
}

/** Profit: estimated (service cost vs sold price) side by side with actual (real invoices/supplier invoices/expenses). */
function profit(bookingId) {
  const db = getDb();
  const b = requireBooking(db, bookingId);
  const position = costPosition(bookingId);
  const {invoiced,has_sale} = prep(db, `SELECT
    (SELECT COALESCE(SUM(GREATEST(total-COALESCE(tax,0),0)),0) FROM invoices WHERE booking_id=bk.id AND status <> 'Cancelled') - ${require('./serviceCosts').credits} AS invoiced,
    EXISTS(SELECT 1 FROM invoices WHERE booking_id=bk.id AND status <> 'Cancelled') AS has_sale
    FROM bookings bk WHERE bk.id=?`).get(bookingId);
  const estimatedRevenue = b.status==='Cancelled' ? invoiced : b.total_price;
  const estimatedCost = position.totals.estimated || position.recognised_cost;
  const expenses = prep(db, `SELECT COALESCE(SUM(amount),0) AS s FROM expenses WHERE related_booking_id = ?`).get(bookingId).s;
  const actualCost = has_sale ? position.recognised_cost : position.posted_cost;
  const estimatedProfit = round2(estimatedRevenue - estimatedCost);
  const actualProfit = round2(invoiced - actualCost - expenses);
  return {
    estimated_revenue: round2(estimatedRevenue), estimated_cost: estimatedCost, estimated_profit: estimatedProfit,
    provisional: actualCost !== position.posted_cost,
    gross_profit:round2(invoiced-actualCost),actual_revenue: round2(invoiced), actual_supplier_cost: round2(actualCost), expenses: round2(expenses), actual_profit: actualProfit,
    margin_percent: invoiced > 0 ? round2((actualProfit / invoiced) * 100) : null
  };
}

function documents(bookingId) {
  const db = getDb();
  return prep(db, 'SELECT * FROM documents WHERE booking_id = ? ORDER BY uploaded_at DESC').all(bookingId);
}

/** Combined timeline + activity history: every real event tied to this booking, newest first. */
function timeline(bookingId) {
  const db = getDb();
  requireBooking(db, bookingId);
  const rows = prep(db, 
    `WITH ev AS (
       SELECT 'bookings' AS source, booking_date AS at, 'Booking created' AS event, booking_code AS reference, notes FROM bookings WHERE id = @b
       UNION ALL SELECT 'bookings' AS source, updated_at, 'Booking ' || LOWER(status), booking_code, NULL FROM bookings WHERE id = @b AND status IN ('Completed', 'Cancelled')
       UNION ALL SELECT 'invoices' AS source, invoice_date, 'Invoice generated', invoice_number, NULL FROM invoices WHERE booking_id = @b
       UNION ALL SELECT 'payments' AS source, payment_date, CASE payment_type WHEN 'Refund' THEN 'Refund issued' WHEN 'Advance' THEN 'Advance received' ELSE 'Payment received' END,
              COALESCE(NULLIF(reference,''), 'PAY-' || id), payment_method || ' - ' || printf('%.2f', amount) FROM payments p
              WHERE p.booking_id = @b OR p.invoice_id IN (SELECT id FROM invoices WHERE booking_id = @b)
       UNION ALL SELECT 'supplier_invoices' AS source, si.invoice_date, 'Supplier invoice recorded', si.invoice_number, s.name FROM supplier_invoices si JOIN suppliers s ON s.id = si.supplier_id WHERE si.booking_id = @b
       UNION ALL SELECT 'supplier_payments' AS source, sp.payment_date, 'Supplier payment made', COALESCE(NULLIF(sp.reference,''), 'SPAY-' || sp.id), s.name FROM supplier_payments sp JOIN suppliers s ON s.id = sp.supplier_id WHERE sp.booking_id = @b
       UNION ALL SELECT 'flights' AS source, f.created_at, 'Flight added', COALESCE(f.pnr, f.flight_number), NULL FROM flights f WHERE f.booking_id = @b
       UNION ALL SELECT 'hotels' AS source, h.created_at, 'Hotel added', h.hotel_name, NULL FROM hotels h WHERE h.booking_id = @b
       UNION ALL SELECT 'visa' AS source, v.created_at, 'Visa added', v.application_number, v.country FROM visa_applications v WHERE v.booking_id = @b
       UNION ALL SELECT 'transportation' AS source, t.created_at, 'Transport added', t.vehicle_number, t.pickup_location FROM transportation t WHERE t.booking_id = @b
       UNION ALL SELECT 'other_services' AS source, o.created_at, o.service_type || ' added', NULL, o.description FROM other_services o WHERE o.booking_id = @b
       UNION ALL SELECT 'documents' AS source, d.uploaded_at, 'Document uploaded', d.file_name, d.document_type FROM documents d WHERE d.booking_id = @b
     ) SELECT * FROM ev WHERE at IS NOT NULL ORDER BY at DESC`
  ).all({ b: bookingId });
  const u=require('./sessionService').current();
  return rows.filter(r=>u.permissions[r.source]?.view&&(!r.source.startsWith('supplier_')||u.capabilities.view_supplier_costs));
}

function getDossier(bookingId) {
  const h=header(bookingId)
  const db=getDb()
  return {
    sharedServices:require('./planStore').references(db,requireBooking(db,bookingId),h.package_snapshot),
    amendments:require('./sessionService').current()?.isOwner?getDb().prepare('SELECT * FROM travel_amendments WHERE booking_id=? ORDER BY changed_at DESC').all(bookingId):[],
    header: h,
    travellers: travellers(bookingId),
    flights: flights(bookingId),
    hotels: hotels(bookingId),
    visa: visa(bookingId),
    transport: transport(bookingId),
    ziyarat: ziyarat(bookingId),
    suppliers: suppliers(bookingId),
    invoices: invoices(bookingId),
    payments: payments(bookingId),
    advances: advances(bookingId),
    outstanding: outstanding(bookingId),
    supplierCosts: supplierCosts(bookingId),
    profit: profit(bookingId),
    documents: documents(bookingId),
    timeline: timeline(bookingId)
  };
}

module.exports = {
  header, travellers, flights, hotels, visa, transport, ziyarat, suppliers,
  invoices, payments, advances, outstanding, supplierCosts, costPosition, estimatedServiceCost,
  profit, documents, timeline, getDossier
};
