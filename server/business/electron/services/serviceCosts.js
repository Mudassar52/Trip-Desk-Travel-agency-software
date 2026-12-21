// Read-only management costing. No automatic bills, payables or changes to the GL.
const { round2 } = require('./money');
const sources = [
  ['flights','flight'], ['hotels','hotel'], ['visa_applications','visa'],
  ['transportation','transport'], ['other_services','other']
];
// Ticket costs are a fallback only when there is no priced live flight on
// the booking. A replacement ticket already carries the old ticket's cost.
const ticketCosts = `SELECT t.id,t.booking_id,t.supplier_id,t.status,
  t.supplier_cost - COALESCE((SELECT SUM(e.supplier_amount) FROM ticket_events e
    WHERE e.ticket_id=t.id AND e.event_type IN ('Void','Refund')),0) AS cost
  FROM tickets t WHERE t.booking_id IS NOT NULL AND t.status <> 'Reissued'
  AND NOT EXISTS (SELECT 1 FROM flights f WHERE f.booking_id=t.booking_id
    AND f.cost>0 AND COALESCE(f.status,'') <> 'Cancelled')
  AND (t.flight_id IS NULL OR EXISTS (SELECT 1 FROM flights f WHERE f.id=t.flight_id
    AND COALESCE(f.status,'') <> 'Cancelled'))`;
// A supplier penalty passed on to the customer is not agency earnings.
const penalties = `SELECT c.booking_id,c.cancel_date,c.supplier_charge_total AS fee
  FROM booking_cancellations c JOIN bookings b ON b.id=c.booking_id
  WHERE b.status='Cancelled' AND COALESCE(c.status,'Active')='Active' AND c.supplier_charge_total>0
    AND NOT EXISTS (SELECT 1 FROM supplier_invoices si WHERE si.booking_id=c.booking_id AND si.total>0)
    AND EXISTS (SELECT 1 FROM invoices i WHERE i.booking_id=c.booking_id AND i.status <> 'Cancelled')`;
const serviceRows = sources.map(([table,kind]) => `
  SELECT booking_id, supplier_id, cost, '${table}:'||id AS service_key, ${({flights:"flight_number",hotels:"hotel_name",visa_applications:"country",transportation:"pickup_location",other_services:"service_type"})[table]} AS label,
    ${kind==='other' ? "CASE WHEN service_type='Ziyarat' THEN 'ziyarat' ELSE 'other' END" : "'"+kind+"'"} AS kind
  FROM ${table} WHERE booking_id IS NOT NULL AND COALESCE(status,'') <> 'Cancelled'`).join(' UNION ALL ') + ` UNION ALL SELECT booking_id,supplier_id,cost,'tickets:'||id,'Ticket #'||id,'flight' AS kind FROM (${ticketCosts}) ticket_costs`;

// Explicit links use a separate bucket per invoice. This keeps two
// services from the same supplier independent, including package rows.
const costRows = `SELECT src.*, COALESCE(-link.bill_id,src.supplier_id) AS bucket
 FROM (${serviceRows}) src LEFT JOIN bill_services link ON link.booking_id=src.booking_id AND link.service_key=src.service_key`;
const billBucket = `CASE WHEN EXISTS(SELECT 1 FROM bill_services bs WHERE bs.bill_id=si.id) THEN -si.id ELSE si.supplier_id END`;
// Older bills have no service keys. Limit releases to their value if
// multiple priced services share an unallocated supplier bucket.
function applyCosts(db, invoices, bills) {
  const multi = new Map(), first = new Map(), estimates = new Map(), byBooking = new Map();
  for (const i of invoices) if (i.booking_id && (!first.has(i.booking_id) || i.d < first.get(i.booking_id).d)) first.set(i.booking_id,i);
  for (const r of db.prepare(`SELECT s.booking_id, s.bucket AS supplier_id, COUNT(*) FILTER(WHERE s.cost>0) AS n, SUM(s.cost) AS amount
    FROM (${costRows}) s JOIN bookings b ON b.id=s.booking_id
    WHERE b.status <> 'Cancelled' GROUP BY s.booking_id,s.bucket`).all()) {
    if (!estimates.has(r.booking_id)) estimates.set(r.booking_id,new Map());
    if(r.n>1 && r.supplier_id>0) multi.set(r.booking_id+":"+r.supplier_id,round2(r.amount));
    estimates.get(r.booking_id).set(r.supplier_id || 0,round2(r.amount));
  }
  for (const b of bills) {
    if (!byBooking.has(b.booking_id)) byBooking.set(b.booking_id,[]);
    byBooking.get(b.booking_id).push(b);
  }
  const planned = [];
  for (const r of db.prepare(penalties).all()) {
    const sale=first.get(r.booking_id);
    if (sale) bills.push({booking_id:r.booking_id,customer_id:sale.customer_id,booking_type:sale.booking_type,
      d:r.cancel_date,amt:round2(r.fee),provisional:true});
  }
  for (const [id, costs] of estimates) {
    const sale = first.get(id);
    if (!sale) continue;
    const entry = (amt,d) => ({booking_id:id,customer_id:sale.customer_id,booking_type:sale.booking_type,d,amt:round2(amt),provisional:true});
    const total = [...costs.values()].reduce((a,b)=>a+b,0);
    if (!total) continue;
    planned.push(entry(total,sale.d));
    bills.push(entry(total,sale.d));
    let unassigned = costs.get(0)||0;
    const seen = new Set();
    for (const bill of (byBooking.get(id)||[]).sort((a,b)=>String(a.d).localeCompare(String(b.d)))) {
      if (bill.amt <= 0) continue;
      let release = 0;
      if (costs.get(bill.supplier_id)>0) {
        const key=id+":"+bill.supplier_id;
        if(multi.has(key)){
          release=Math.min(multi.get(key),bill.amt);
          multi.set(key,round2(multi.get(key)-release));
        } else if (!seen.has(bill.supplier_id)) release = costs.get(bill.supplier_id);
        seen.add(bill.supplier_id);
      } else {
        release = Math.min(unassigned,bill.amt);
        unassigned = round2(unassigned-release);
      }
      if (release) bills.push(entry(-release,bill.d > sale.d ? bill.d : sale.d));
    }
  }
  return {estimates,planned,plannedIds:new Set(planned.map(r=>r.booking_id))};
}


// Dossiers group by booking, including bookings awaiting a customer invoice.
// Match bills by supplier first. Allocate unmatched bills against anonymous
// service estimates in a stable order, keeping the breakdown additive.
const pendingGross = 'COALESCE((SELECT SUM(amount) FROM pending_cancellation_credits WHERE booking_id=bk.id),0)';
const credits = `(COALESCE((SELECT SUM(amount-tax_amount) FROM pending_cancellation_credits WHERE booking_id=bk.id),0)+COALESCE((SELECT SUM(GREATEST(n.amount-COALESCE(n.tax_amount,0),0)) FROM credit_notes n JOIN invoices i ON i.id=n.invoice_id
  WHERE i.booking_id=bk.id AND n.party_type='customer' AND n.status='Active' AND n.note_type='Credit'),0))`;
const recoveries = `(COALESCE((SELECT SUM(GREATEST(n.amount-COALESCE(n.tax_amount,0),0)) FROM credit_notes n JOIN supplier_invoices i ON i.id=n.supplier_invoice_id
  WHERE i.booking_id=bk.id AND n.party_type='supplier' AND n.status='Active' AND n.note_type='Credit'),0)
  + COALESCE((SELECT SUM(amount) FROM cancellation_cost_credits WHERE booking_id=bk.id),0))`;
const kinds=['flight','hotel','visa','transport','ziyarat','other'];
const residualCTE = `svc AS (SELECT kind, service_key, bucket AS supplier_id, cost AS est,
    COUNT(*) OVER (PARTITION BY bucket) AS n FROM (${costRows}) src
    WHERE src.booking_id=bk.id AND bk.status <> 'Cancelled' AND cost>0),
  billed AS (SELECT ${billBucket} AS supplier_id,SUM(GREATEST(total-COALESCE(tax,0),0)) AS amt
    FROM supplier_invoices si WHERE si.booking_id=bk.id GROUP BY 1),
  unmatched AS (SELECT COALESCE(SUM(amt),0) AS covered FROM billed x WHERE x.supplier_id>0 AND NOT EXISTS
    (SELECT 1 FROM svc WHERE supplier_id=x.supplier_id)),
  remaining AS (
    SELECT kind,service_key,s.supplier_id, CASE
      WHEN s.supplier_id IS NOT NULL AND (s.n=1 OR s.supplier_id<0) THEN CASE WHEN x.amt>0 THEN 0 ELSE est END
      ELSE GREATEST(0,LEAST(est,SUM(est) OVER (PARTITION BY s.supplier_id ORDER BY service_key)
        -CASE WHEN s.supplier_id IS NULL THEN covered ELSE COALESCE(x.amt,0) END)) END AS residual
    FROM svc s LEFT JOIN billed x ON x.supplier_id=s.supplier_id CROSS JOIN unmatched)`;
const dossierJoin = `CROSS JOIN LATERAL (
  WITH ${residualCTE}
  SELECT COALESCE((SELECT SUM(amt) FROM billed),0)-${recoveries} AS cost_actual,
    ${credits} AS credited,
    COALESCE((SELECT SUM(n.amount) FROM credit_notes n JOIN invoices i ON i.id=n.invoice_id
      WHERE i.booking_id=bk.id AND n.party_type='customer' AND n.status='Active' AND n.note_type='Credit'),0)+${pendingGross} AS gross_credit,
    COALESCE(SUM(residual),0)+fees.penalty AS pending_cost, 
    ${kinds.map(k=>"COALESCE(SUM(CASE WHEN kind='"+k+"' THEN residual ELSE 0 END),0)"+(k==="other"?"+fees.penalty":"")+" AS c_"+k).join(', ')}
  FROM (SELECT COALESCE((SELECT SUM(fee) FROM (${penalties}) pc WHERE pc.booking_id=bk.id),0) AS penalty) fees
  LEFT JOIN remaining ON TRUE GROUP BY fees.penalty
) costing`;
module.exports={billBucket,residualCTE,penalties,applyCosts,serviceRows,ticketCosts,credits,recoveries,dossierJoin};
