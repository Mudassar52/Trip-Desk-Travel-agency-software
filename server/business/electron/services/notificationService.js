const { getDb } = require('../../src/database/db');
const { formatMoney } = require('./moneyFormat');

function scope(){
 const user=require('./sessionService').current();
 const modules=Object.keys(user.permissions).filter(k=>user.permissions[k].view);
 if(modules.includes('followups'))modules.push('follow_ups');
 const keys=modules.map(()=>'?').join(',')||'NULL';
 return {from:'FROM notifications n LEFT JOIN alert_reads r ON n.id=r.alert AND r.user_id=? WHERE (n.user_id IS NULL OR n.user_id=?) AND n.record_type IN ('+keys+')',args:[user.id,user.id,...modules]};
}
function list({unreadOnly=false,limit=50}={}){
 const {from,args}=scope();
 return getDb().prepare('SELECT n.*,CASE WHEN r.alert IS NOT NULL THEN 1 ELSE n.is_read END AS is_read '+from+(unreadOnly?' AND n.is_read=0 AND r.alert IS NULL':'')+' ORDER BY n.created_at DESC,n.id DESC LIMIT ?').all(...args,Math.max(1,Math.min(500,Number(limit)||50)));
}
function unreadCount(){
 const {from,args}=scope();
 return getDb().prepare('SELECT count(*) AS c '+from+' AND n.is_read=0 AND r.alert IS NULL').get(...args).c;
}
function markRead(id){
 const {from,args}=scope();
 getDb().prepare('INSERT INTO alert_reads(alert,user_id) SELECT n.id,?::integer '+from+(id==null?'':' AND n.id=?')+' ON CONFLICT DO NOTHING').run(args[0],...args,...(id==null?[]:[id]));
 return {success:true};
}
function markAllRead(){return markRead();}
function create({ notif_type, title, message, record_type, record_id, user_id = null }) {
  const db = getDb();
  const result = db
    .prepare('INSERT INTO notifications (notif_type, title, message, record_type, record_id, user_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(notif_type, title, message || null, record_type || null, record_id || null, user_id);
  return { id: result.lastInsertRowid };
}

/**
 * Scans the real, current state of the database for anything Section 55
 * calls a notification-worthy condition, and creates a notification row
 * for any that don't already have one. Idempotent: safe to call on every
 * app start or on a timer, since it checks `record_type`+`record_id`
 * before inserting so nothing gets duplicated.
 */
function generateScan() {
  const db = getDb();
  const exists = db.prepare('SELECT id FROM notifications WHERE notif_type = ? AND record_type = ? AND record_id = ? AND is_read = 0');
  let created = 0;

  function notifyOnce(notif_type, record_type, record_id, title, message) {
    if (exists.get(notif_type, record_type, record_id)) return;
    create({ notif_type, title, message, record_type, record_id });
    created += 1;
  }

  // Overdue customer payments (unpaid/partial invoices past due date)
  db.prepare(
    `SELECT i.id, i.invoice_number, i.remaining_amount, c.full_name FROM invoices i
     JOIN customers c ON c.id = i.customer_id
     WHERE i.status IN ('Unpaid','Partially Paid','Overdue') AND i.due_date IS NOT NULL AND date(i.due_date) < date('now')`
  ).all().forEach((i) => {
    notifyOnce('PaymentOverdue', 'invoices', i.id, `Payment overdue — ${i.invoice_number}`, `${i.full_name} owes ${formatMoney(i.remaining_amount)} on invoice ${i.invoice_number}.`);
  });

  // Pending supplier payments (unpaid/partial supplier invoices past due date)
  db.prepare(
    `SELECT si.id, si.invoice_number, si.remaining_amount, s.name FROM supplier_invoices si
     JOIN suppliers s ON s.id = si.supplier_id
     WHERE si.status IN ('Unpaid','Partially Paid','Overdue') AND si.due_date IS NOT NULL AND date(si.due_date) < date('now')`
  ).all().forEach((si) => {
    notifyOnce('SupplierPaymentPending', 'supplier_invoices', si.id, `Supplier payment due — ${si.invoice_number}`, `${formatMoney(si.remaining_amount)} owed to ${si.name} on ${si.invoice_number}.`);
  });

  // Visa deadlines within 7 days
  db.prepare(
    `SELECT id, deadline_type, title, due_date, booking_id FROM deadlines
     WHERE deadline_type = 'Visa' AND status = 'Pending' AND due_date <= date('now', '+7 days')`
  ).all().forEach((d) => {
    notifyOnce('VisaDeadline', 'deadlines', d.id, d.title || 'Visa deadline approaching', `Due ${d.due_date}.`);
  });

  // Passport expiry within 90 days - customers as well as travellers
  require('./passportAlertService').expiringSoon(90).forEach((t) => {
    notifyOnce('PassportExpiry', t.kind === 'Customer' ? 'customers' : 'travellers', t.id, `Passport expiring soon — ${t.name}`, `Expires ${t.expiry} (${t.days_left} day(s) left).`);
  });

  // Flight/ticketing and hotel-cancellation deadlines
  db.prepare(
    `SELECT id, deadline_type, title, due_date FROM deadlines
     WHERE deadline_type IN ('Ticketing','HotelCancellation') AND status = 'Pending' AND due_date <= date('now', '+7 days')`
  ).all().forEach((d) => {
    notifyOnce(d.deadline_type === 'Ticketing' ? 'FlightDeadline' : 'HotelDeadline', 'deadlines', d.id, d.title || `${d.deadline_type} deadline approaching`, `Due ${d.due_date}.`);
  });

  // Follow-ups due today or overdue
  db.prepare(
    `SELECT f.id, c.full_name FROM follow_ups f LEFT JOIN customers c ON c.id = f.customer_id
     WHERE f.status = 'Pending' AND f.follow_up_date <= date('now')`
  ).all().forEach((f) => {
    notifyOnce('FollowUpDue', 'follow_ups', f.id, 'Follow-up due', f.full_name ? `Follow up with ${f.full_name}.` : 'A scheduled follow-up is due.');
  });

  // Overdue staff tasks
  db.prepare(
    `SELECT id, title FROM tasks WHERE status NOT IN ('Completed','Cancelled') AND due_date IS NOT NULL AND date(due_date) < date('now')`
  ).all().forEach((t) => {
    notifyOnce('TaskOverdue', 'tasks', t.id, `Task overdue — ${t.title}`, 'This task is past its due date.');
  });

  // Bookings still pending confirmation
  db.prepare(`SELECT id, booking_code FROM bookings WHERE status = 'Pending'`).all().forEach((b) => {
    notifyOnce('BookingConfirmationPending', 'bookings', b.id, `Booking confirmation pending — ${b.booking_code}`, 'This booking is still awaiting confirmation.');
  });

  // Departure gate: trips leaving within 14 days that still have problems and nobody has signed off
  const readiness = require('./readinessService');
  db.prepare(
    `SELECT id, booking_code, departure_date FROM bookings
     WHERE status NOT IN ('Cancelled','Completed') AND ready_at IS NULL
       AND date(departure_date) BETWEEN date('now') AND date('now', '+' || ? || ' days')`
  ).all(require('./workflowSettings').num('wf_not_ready_alert_days')).forEach((b) => {
    const r = readiness.check(b.id);
    if (r.applicable && r.blockers > 0) {
      notifyOnce('BookingNotReady', 'bookings', b.id, `Not ready to travel — ${b.booking_code}`, `Departs ${b.departure_date} with ${r.blockers} open problem(s): ${r.items.filter((i) => i.status === 'blocker').slice(0, 3).map((i) => i.label).join(', ')}.`);
    }
  });

  return { created };
}

/** One transaction for the whole scan: one commit instead of one per notification, and all-or-nothing if it is interrupted. */
function generate() { return getDb().transaction(generateScan)(); }

module.exports = { list, unreadCount, markRead, markAllRead, create, generate };
