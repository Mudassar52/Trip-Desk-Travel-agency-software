const { getDb } = require('../../src/database/db');
const money = require('./money');
const deadlineService = require('./deadlineService');
const returns = require('./ticketReturns');
const creditNotes = require('./creditNoteService');

/**
 * Per-passenger air tickets. Every passenger has their own ticket row with fare, taxes, baggage, cost, price, commission
 * and status (Booked, Issued, Void, Refunded, Reissued), so partial issuance, per-ticket profit and per-ticket
 * refunds are possible.
 * Profit of a ticket = price - cost + airline commission, then adjusted by its events:
 *   Void / Refund: the passenger is refunded customer_amount and the airline credits supplier_amount (penalties are
 *                  already inside those two figures; penalty and agency_fee are kept for the record).
 *   Reissue:       the passenger pays customer_amount extra and the airline charges supplier_amount extra.
 * Each event can also post to the books by passing invoice_id (customer credit note / debit note) and/or
 * supplier_invoice_id (supplier credit note); without them only the event is recorded.
 */
const TRIP_TYPES = ['One-way', 'Return', 'Multi-city'];
const STATUSES = ['Booked', 'Issued', 'Void', 'Refunded', 'Reissued'];
const FIELDS = ['booking_id', 'flight_id', 'traveller_id', 'passenger_customer_id', 'passenger_name', 'pnr', 'ticket_no', 'trip_type', 'airline', 'baggage', 'base_fare', 'taxes',
  'supplier_cost', 'selling_price', 'airline_commission', 'supplier_id', 'status', 'issue_date', 'time_limit', 'notes'];
const NUMERIC = ['base_fare', 'taxes', 'supplier_cost', 'selling_price', 'airline_commission'];

// Use the same business day as the Air Tickets form, including around midnight.
const ticketDay = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Karachi' });

function clean(payload, existing = {}) {
  const p = { ...existing, ...payload };
  p.passenger_name = String(p.passenger_name || '').trim();
  if (!p.passenger_name) throw new Error('Passenger name is required.');
  p.ticket_no = p.ticket_no ? String(p.ticket_no).trim() : null;
  p.pnr = p.pnr ? String(p.pnr).trim().toUpperCase() : null;
  p.trip_type = p.trip_type || 'One-way';
  if (!TRIP_TYPES.includes(p.trip_type)) throw new Error('Trip type must be One-way, Return or Multi-city.');
  p.status = p.status || 'Booked';
  if (!STATUSES.includes(p.status)) throw new Error('Invalid ticket status.');
  for (const f of NUMERIC) {
    p[f] = money.round2(p[f]);
    if (p[f] < 0) throw new Error('Fare, tax, cost, price and commission cannot be negative.');
  }
  if (p.status === 'Issued' && !p.ticket_no) throw new Error('An issued ticket needs its ticket number.');
  require('./validation').assertValidDate(p.time_limit,'Ticketing time limit');
  require('./validation').assertValidDate(p.issue_date,'Issue date');
  if (p.time_limit && !/^\d{4}-\d{2}-\d{2}/.test(String(p.time_limit))) throw new Error('Ticketing time limit must look like YYYY-MM-DD.');
  if (p.status === 'Issued') {
    const today = ticketDay();
    if (!p.issue_date) p.issue_date = today;
    if (String(p.issue_date).slice(0, 10) > today) throw Error('Issue date cannot be in the future.');
  }
  return p;
}

function withProfit(t, events) {
  // The replacement carries the cumulative price, cost and commission.
  // Retain original fare fields and the full event history for audit.
  if (t.status === 'Reissued') return { ...t, events, revenue: 0, cost: 0, profit: 0 };
  let revenue = t.selling_price; let cost = t.supplier_cost;
  for (const e of events) {
    if (e.event_type === 'Reissue') { revenue += e.customer_amount; cost += e.supplier_amount; }
    else { revenue -= e.customer_amount; cost -= e.supplier_amount; }
  }
  return { ...t, events, revenue: money.round2(revenue), cost: money.round2(cost), profit: money.round2(revenue - cost + t.airline_commission) };
}

function syncDeadline(db, id, p) {
  const t = db.prepare('SELECT deadline_id FROM tickets WHERE id = ?').get(id);
  const needs = p.time_limit && (p.status === 'Booked');
  if (needs && !t.deadline_id) {
    const d = deadlineService.create({ deadline_type: 'Ticketing', title: `Issue ticket: ${p.passenger_name}${p.pnr ? ` (PNR ${p.pnr})` : ''}`, due_date: String(p.time_limit).slice(0, 10), booking_id: p.booking_id || null, traveller_id: p.traveller_id || null, supplier_id: p.supplier_id || null });
    db.prepare('UPDATE tickets SET deadline_id = ? WHERE id = ?').run(d.id, id);
  } else if (needs && t.deadline_id) {
    db.prepare("UPDATE deadlines SET due_date = ? WHERE id = ? AND status = 'Pending'").run(String(p.time_limit).slice(0, 10), t.deadline_id);
  } else if (!needs && t.deadline_id) {
    db.prepare("UPDATE deadlines SET status = 'Completed' WHERE id = ? AND status = 'Pending'").run(t.deadline_id);
  }
}

function create(payload) {
  const p = clean(payload);
  const db = getDb();
  if(!['Booked','Issued'].includes(p.status))throw Error('Create a booked or issued ticket first.');
  if (p.ticket_no && db.prepare('SELECT 1 FROM tickets WHERE ticket_no = ?').get(p.ticket_no)) throw new Error(`Ticket number ${p.ticket_no} already exists.`);
  const tx = db.transaction(() => {
    const params = {}; for (const f of FIELDS) params[f] = p[f] ?? null;
    const id = db.prepare(`INSERT INTO tickets (${FIELDS.join(', ')}) VALUES (${FIELDS.map((f) => `@${f}`).join(', ')})`).run(params).lastInsertRowid;
    syncDeadline(db, id, p);
    db.prepare("INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Ticket Created', 'ticket', ?, ?)").run(id, `Ticket for ${p.passenger_name}${p.ticket_no ? ' ' + p.ticket_no : ''}`);
    return id;
  });
  return { id: tx() };
}

function update(id, payload) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  if (!cur) throw new Error('Ticket not found.');
  if (['Void', 'Refunded', 'Reissued'].includes(cur.status)) throw new Error(`A ${cur.status.toLowerCase()} ticket can no longer be edited.`);
  if (payload.status && payload.status !== cur.status && !['Booked', 'Issued'].includes(payload.status)) throw new Error('Use Void, Refund or Reissue to change the ticket to that status.');
  if ((cur.booking_id && payload.booking_id !== undefined && Number(payload.booking_id) !== Number(cur.booking_id)) ||
      (cur.supplier_id && payload.supplier_id !== undefined && Number(payload.supplier_id) !== Number(cur.supplier_id)))
    throw Error('Existing ticket links cannot be reassigned.');
  for(const field of ['flight_id','traveller_id','passenger_customer_id']){
    if(payload[field]!==undefined && Number(payload[field])!==Number(cur[field]))throw Error('Ticket passenger links cannot be reassigned.');
  }
  if(cur.status==='Issued' && (payload.status==='Booked'||(payload.ticket_no!==undefined && payload.ticket_no!==cur.ticket_no)))throw Error('Use Reissue to replace an issued ticket.');
  const p = clean(payload, cur);
  if (p.ticket_no && db.prepare('SELECT 1 FROM tickets WHERE ticket_no = ? AND id <> ?').get(p.ticket_no, id)) throw new Error(`Ticket number ${p.ticket_no} already exists.`);
  const tx = db.transaction(() => {
    const current=db.prepare('SELECT * FROM tickets WHERE id=? FOR UPDATE').get(id);
    if(!current||JSON.stringify(current)!==JSON.stringify(cur))throw Error('Ticket changed. Reload and try again.');
    const params = { id }; for (const f of FIELDS) params[f] = p[f] ?? null;
    db.prepare(`UPDATE tickets SET ${FIELDS.map((f) => `${f} = @${f}`).join(', ')} WHERE id = @id`).run(params);
    syncDeadline(db, id, p);
  });
  tx();
  return { success: true };
}

function get(id) {
  const db = getDb();
  const t = db.prepare('SELECT t.*, f.flight_number, b.booking_code, s.name AS supplier_name FROM tickets t LEFT JOIN flights f ON f.id=t.flight_id LEFT JOIN bookings b ON b.id = t.booking_id LEFT JOIN suppliers s ON s.id = t.supplier_id WHERE t.id = ?').get(id);
  if (!t) throw new Error('Ticket not found.');
  return withProfit(t, db.prepare(`SELECT e.*,r.customer_id AS refund_customer_id,r.outstanding AS refund_remaining,
    s.id AS settlement_id,s.refund_due-s.refund_received AS supplier_remaining
    FROM ticket_events e LEFT JOIN ticket_returns r ON r.id=e.id
    LEFT JOIN supplier_cancellation_settlements s ON s.ticket_event_id=e.id WHERE e.ticket_id = ? ORDER BY e.id`).all(id));
}

function list({ search = '', status = 'All', bookingId = null, page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const where = []; const p = {};
  if (search && search.trim()) { where.push('(t.passenger_name LIKE @q OR t.ticket_no LIKE @q OR t.pnr LIKE @q)'); p.q = `%${search.trim()}%`; }
  if (status && status !== 'All') { where.push('t.status = @status'); p.status = status; }
  if (bookingId) { where.push('t.booking_id = @bookingId'); p.bookingId = bookingId; }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM tickets t ${w}`).get(p).c;
  const rows = db.prepare(
    `SELECT t.*, f.flight_number, b.booking_code, s.name AS supplier_name FROM tickets t LEFT JOIN flights f ON f.id=t.flight_id LEFT JOIN bookings b ON b.id = t.booking_id LEFT JOIN suppliers s ON s.id = t.supplier_id
      ${w} ORDER BY t.id DESC LIMIT @limit OFFSET @offset`
  ).all({ ...p, limit: pageSize, offset: (Math.max(1, page) - 1) * pageSize });
  const ev = db.prepare(`SELECT e.*,r.customer_id AS refund_customer_id,r.outstanding AS refund_remaining,
    s.id AS settlement_id,s.refund_due-s.refund_received AS supplier_remaining
    FROM ticket_events e LEFT JOIN ticket_returns r ON r.id=e.id
    LEFT JOIN supplier_cancellation_settlements s ON s.ticket_event_id=e.id WHERE e.ticket_id = ?`);
  return { rows: rows.map((t) => withProfit(t, ev.all(t.id))), total, page, pageSize };
}

/** Void / Refund / Reissue. See the header for what the amounts mean. */
function recordEvent(ticketId, payload, userId = null) {
  const db = getDb();
  const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!t) throw new Error('Ticket not found.');
  const type = payload.event_type;
  if (!['Void', 'Refund', 'Reissue'].includes(type)) throw new Error('Event must be Void, Refund or Reissue.');
  if (t.status !== 'Issued') throw new Error(`Only an issued ticket can be ${type === 'Reissue' ? 'reissued' : type === 'Void' ? 'voided' : 'refunded'} (this one is ${t.status}).`);
  require('./validation').assertValidDate(payload.event_date,'Ticket event date');
  const today = ticketDay();
  const date = payload.event_date ? String(payload.event_date).slice(0, 10) : today;
  if (date > today) throw Error('Ticket event date cannot be in the future.');
  if (t.issue_date && date < String(t.issue_date).slice(0, 10)) {
    throw Error('Ticket event date cannot be before the issue date (' + String(t.issue_date).slice(0, 10) + ').');
  }
  const ca = money.round2(payload.customer_amount); const sa = money.round2(payload.supplier_amount);
  const penalty = money.round2(payload.penalty); const fee = money.round2(payload.agency_fee);
  if ([ca, sa, penalty, fee].some((x) => x < 0)) throw new Error('Amounts cannot be negative.');
  if (type !== 'Reissue') {
    if (money.gt(ca, t.selling_price)) throw new Error(`Refund to the passenger (${ca}) cannot be more than the ticket price (${t.selling_price}).`);
    if (money.gt(sa, t.supplier_cost)) throw new Error(`Airline credit (${sa}) cannot be more than the ticket cost (${t.supplier_cost}).`);
  } else if (!payload.new_ticket_no || !String(payload.new_ticket_no).trim()) throw new Error('A reissue needs the new ticket number.');

  const tx = db.transaction(() => {
    const current = db.prepare('SELECT * FROM tickets WHERE id = ? FOR UPDATE').get(ticketId);
    if (!current || JSON.stringify(current) !== JSON.stringify(t)) throw Error('Ticket changed. Reload and try again.');
    if (payload.invoice_id != null || payload.supplier_invoice_id != null) {
      if (!t.booking_id) throw Error('Link the ticket to its booking before posting.');
      if (payload.invoice_id != null) {
        const match = db.prepare(`SELECT i.id FROM invoices i JOIN bookings b ON b.id=i.booking_id AND b.customer_id=i.customer_id
          WHERE i.id=? AND b.id=? AND i.status <> 'Cancelled' FOR UPDATE`).get(payload.invoice_id,t.booking_id);
        if (!match) throw Error('Invoice must match the ticket booking and customer.');
        if (!ca) throw Error('Enter the passenger amount or clear the invoice.');
      }
      if (payload.supplier_invoice_id != null) {
        if (type === 'Reissue') throw Error('Supplier credits cannot be posted on reissue.');
        if (!t.supplier_id || !db.prepare(`SELECT id FROM supplier_invoices
          WHERE id=? AND booking_id=? AND supplier_id=? AND status <> 'Cancelled' FOR UPDATE`)
          .get(payload.supplier_invoice_id,t.booking_id,t.supplier_id)) throw Error('Bill must match the ticket booking and supplier.');
        if (!sa) throw Error('Enter the airline credit or clear the bill.');
      }
    }
    if(payload.paid_return && t.booking_id && db.prepare("SELECT status FROM bookings WHERE id=? FOR UPDATE").get(t.booking_id)?.status==='Cancelled') throw Error('Booking already cancelled.');
    const paidInvoice=type==='Reissue'?null:returns.reserve(db,t,payload,ca,false,date);
    const paidBill=type==='Reissue'?null:returns.reserve(db,t,payload,sa,true,date);
    let newTicketId = null; let ccn = null; let scn = null;
    const reason = `Ticket ${t.ticket_no || '#' + t.id} (${t.passenger_name}) ${type.toLowerCase()}${payload.notes ? ': ' + payload.notes : ''}`;
    if (type === 'Reissue') {
      newTicketId = create({
        ...t, id: undefined, ticket_no: String(payload.new_ticket_no).trim(), status: 'Issued', issue_date: date, deadline_id: null, time_limit: null,
        selling_price: t.selling_price + ca, supplier_cost: t.supplier_cost + sa, reissued_from_id: t.id, notes: `Reissue of ${t.ticket_no || '#' + t.id}`
      }).id;
      db.prepare('UPDATE tickets SET reissued_from_id = ? WHERE id = ?').run(t.id, newTicketId);
    }
    db.prepare('UPDATE tickets SET status = ? WHERE id = ?').run(type === 'Void' ? 'Void' : type === 'Refund' ? 'Refunded' : 'Reissued', ticketId);
    if (!paidInvoice && payload.invoice_id && ca > 0) {
      if (type === 'Reissue') ccn = creditNotes.createCustomerDebit({ invoice_id: payload.invoice_id, amount: ca, reason, note_date: date }, userId).id;
      else ccn = creditNotes.createCustomerCredit({ invoice_id: payload.invoice_id, amount: ca, reason, note_date: date }, userId).id;
    }
    if (!paidBill && payload.supplier_invoice_id && sa > 0 && type !== 'Reissue') scn = creditNotes.createSupplierCredit({ supplier_invoice_id: payload.supplier_invoice_id, amount: sa, reason, note_date: date }, userId).id;
    const id = db.prepare(
      `INSERT INTO ticket_events (ticket_id, event_type, event_date, customer_amount, supplier_amount, penalty, agency_fee, new_ticket_id, customer_credit_note_id, supplier_credit_note_id, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(ticketId, type, date, ca, sa, penalty, fee, newTicketId, ccn, scn, payload.notes || null, userId).lastInsertRowid;
    if(paidInvoice || paidBill) returns.link(db,id,t,paidInvoice,paidBill,sa,reason);
    syncDeadline(db, ticketId, { ...t, status: 'x' });
    db.prepare("INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, 'ticket', ?, ?)").run(userId, `Ticket ${type}`, ticketId, reason);
    return { id, new_ticket_id: newTicketId, customer_credit_note_id: ccn, supplier_credit_note_id: scn };
  });
  return tx();
}

/** A flight may already be partly ticketed. Lock legs before finding missing passengers. */
function backfillFromFlights(flightId=null) {
  const db=getDb(),service=require('./flightService');
  return db.transaction(()=>{
    const flights=db.prepare(`SELECT f.*,b.customer_id AS holder FROM flights f
      LEFT JOIN bookings b ON b.id=f.booking_id
      WHERE COALESCE(f.status,'')<>'Cancelled' AND COALESCE(b.status,'')<>'Cancelled'
      ${flightId?'AND f.id=?':''} ORDER BY f.id FOR UPDATE OF f`).all(...(flightId?[flightId]:[]));
    let created=0,skipped=0,review=0;
    for(const f of flights){
      const pax=service.members.list(f.id).members.filter(m=>m.on_flight&&!m.off_booking)
        .map(m=>({...m,customer:m.is_lead?f.holder:null}));
      for(const c of service.passengers.list(f.id)){
        if(c.customer_id!==f.holder)pax.push({customer:c.customer_id,name:c.full_name});
      }
      const existing=db.prepare('SELECT passenger_customer_id,traveller_id,passenger_name FROM tickets WHERE flight_id=?').all(f.id);
      for(const x of pax){
        if(existing.some(t=>x.traveller_id?t.traveller_id===x.traveller_id:
          t.passenger_customer_id===x.customer||(!t.traveller_id&&!t.passenger_customer_id&&t.passenger_name===x.name))){ skipped++;continue; }
        const number=String(x.ticket_number||(pax.length===1?f.ticket_number:'')||'').trim();
        if(number&&db.prepare('SELECT id FROM tickets WHERE ticket_no=?').get(number)){review++;continue;}
        create({booking_id:f.booking_id,flight_id:f.id,supplier_id:f.supplier_id,traveller_id:x.traveller_id||null,
          passenger_customer_id:x.customer||null,passenger_name:x.name,airline:f.airline,pnr:f.pnr,
          baggage:x.baggage||f.baggage||null,ticket_no:number||null,status:number?'Issued':'Booked'});
        created++;
      }
    }
    return {created,skipped,review};
  })();
}
module.exports = { TRIP_TYPES, STATUSES, create, update, get, list, recordEvent, backfillFromFlights };
