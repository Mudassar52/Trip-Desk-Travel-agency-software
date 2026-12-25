const { getDb } = require('../../src/database/db');
const links = require('./groupBookingLink');
const packages = require('./packageService');
const ops = require('./umrahOpsService');
const profit = require('./profitService');
const rates = require('./departureRates');
const { round2 } = require('./money');
const actor = () => require('./sessionService').current().username;
const label = (x) =>
  String(x ?? '')
    .trim()
    .slice(0, 400);
const active = (b) => b.status !== 'Cancelled';
function releaseRooms(db, type, id, except = 0) {
  if (!['Umrah', 'Hajj'].includes(type)) return;
  const j = links.GROUPS[type].junction;
  db.prepare(
    `DELETE FROM room_assignments a USING rooms r WHERE a.room_id=r.id AND r.group_type=? AND r.group_id=?
 AND NOT EXISTS(SELECT 1 FROM bookings b WHERE b.group_type=r.group_type AND b.group_id=r.group_id AND b.status<>'Cancelled'
 AND b.id<>? AND b.customer_id=a.customer_id AND (a.traveller_id IS NULL OR EXISTS
 (SELECT 1 FROM booking_travellers t WHERE t.booking_id=b.id AND t.traveller_id=a.traveller_id)))
 AND NOT EXISTS(SELECT 1 FROM ${j} j WHERE a.traveller_id IS NULL AND j.group_id=r.group_id AND j.customer_id=a.customer_id AND j.booking_id IS NULL)`,
  ).run(type, id, except);
}
function report(db, type, id) {
  const g = links.GROUPS[type];
  const group = db.prepare('SELECT * FROM ' + g.parent + ' WHERE id=?').get(id);
  const used = db
    .prepare('SELECT COALESCE(SUM(seats),0) AS n FROM ' + g.junction + ' WHERE ' + g.fk + '=?')
    .get(id).n;
  const rows = db
    .prepare(
      `SELECT b.id,b.booking_code,b.status,b.customer_id,b.package_id,b.party_ref,b.passenger_kind,b.sharing,b.number_of_passengers,b.lap_infants,
 b.total_price,b.paid_amount,b.remaining_amount,b.ready_at,
 (SELECT COALESCE(SUM(s.paid_amount),0) FROM supplier_invoices s WHERE s.booking_id=b.id) AS supplier_applied,
 CASE WHEN b.status='Cancelled' THEN COALESCE((SELECT SUM(GREATEST(i.remaining_amount-
   COALESCE((SELECT SUM(pc.amount) FROM pending_cancellation_credits pc WHERE pc.invoice_id=i.id),0),0))
   FROM invoices i WHERE i.booking_id=b.id AND i.status<>'Cancelled'),0)
 ELSE GREATEST(b.remaining_amount,COALESCE((SELECT SUM(i.remaining_amount) FROM invoices i WHERE i.booking_id=b.id AND i.status<>'Cancelled'),0)) END AS customer_due,
 c.full_name AS customer_name,c.passport_number,c.passport_expiry_date,c.cnic AS local_id,c.phone,
 (SELECT COALESCE(SUM(s.refund_due-s.refund_received),0) FROM supplier_cancellation_settlements s WHERE s.booking_id=b.id AND s.status<>'Reversed') AS supplier_due,
 (SELECT COALESCE(SUM(s.remaining_amount),0) FROM supplier_invoices s WHERE s.booking_id=b.id) AS supplier_payable,
 (SELECT COALESCE(SUM(r.refund_amount),0) FROM refunds r WHERE r.booking_id=b.id) AS refunded,
 COALESCE((SELECT CASE WHEN bc.refund_id IS NOT NULL THEN 0 ELSE GREATEST(bc.refund_amount-
    COALESCE((SELECT SUM(r.refund_amount) FROM refunds r WHERE r.cancellation_id=bc.id),0),0) END
    FROM booking_cancellations bc WHERE bc.booking_id=b.id AND bc.status='Active' ORDER BY bc.id DESC LIMIT 1),
   (SELECT COALESCE(SUM(p.amount),0) FROM pending_cancellation_credits p WHERE p.booking_id=b.id)) AS refund_due
 FROM bookings b JOIN customers c ON c.id=b.customer_id WHERE b.group_type=? AND b.group_id=? ORDER BY b.id`,
    )
    .all(type, id);
  const summary = profit.getByBookings(rows.map((b) => b.id));
  const people = type === 'Tour' ? tourPeople(db, id, rows) : ops.people(type, id);
  const rooms = type === 'Tour' ? [] : ops.listRooms(type, id);
  const queue = db
    .prepare(
      'SELECT q.*,c.full_name,p.package_name FROM departure_queue q JOIN customers c ON c.id=q.customer_id JOIN packages p ON p.id=q.package_id WHERE group_type=? AND group_id=? ORDER BY q.id',
    )
    .all(type, id);
  const stops = type === 'Hajj' ? db.prepare('SELECT * FROM hajj_stops WHERE group_id=? ORDER BY id').all(id) : [];
  const history = db
    .prepare('SELECT * FROM departure_events WHERE group_type=? AND group_id=? ORDER BY id DESC LIMIT 150')
    .all(type, id);
  const close = db
    .prepare(
      "SELECT * FROM departure_events WHERE group_type=? AND group_id=? AND action IN ('Close','Reopen') ORDER BY id DESC LIMIT 1",
    )
    .get(type, id);
  const outstanding = round2(
    rows.reduce(
      (s, b) =>
        s +
        Math.abs(b.customer_due) +
        Math.abs(b.supplier_payable) +
        Math.abs(b.refund_due) +
        Math.abs(b.supplier_due),
      0,
    ),
  );
  const names = rows.filter(active).reduce((n, b) => n + b.number_of_passengers, 0);
  const allocations=type==='Tour'?db.prepare('SELECT * FROM travel_allocations WHERE tour_id=? ORDER BY booking_id,passenger').all(id):[];
  if(type==='Tour'){
    const seats=new Map(allocations.map(a=>[a.booking_id+':'+a.passenger,a]));
    const bookings=new Map(rows.map(b=>[b.booking_code,b.id]));
    const sequence=new Map();
    for(const person of people){
      const key=bookings.get(person.booking_code);
      if(!key)continue;
      const index=(sequence.get(key)||0)+1;
      sequence.set(key,index);
      const a=seats.get(key+':'+index);
      if(a)Object.assign(person,{vehicle:a.vehicle,seat:a.seat,room:a.room});
    }
  }
  return {
    allocations,
    group,
    rows,
    summary,
    people,
    rooms,
    queue,
    stops,
    history,
    used,
    names,
    outstanding,
    closed: close?.action === 'Close' ? close : null,
  };
}
function tourPeople(db, id, rows) {
  const names = db
    .prepare(
      'SELECT c.id AS customer_id,c.full_name AS name,c.passport_number,c.passport_expiry_date,c.cnic AS local_id,c.phone FROM tour_passengers j JOIN customers c ON c.id=j.customer_id WHERE tour_id=? AND booking_id IS NULL',
    )
    .all(id);
  for (const b of rows.filter(active)) {
    names.push({ name: b.customer_name, booking_code: b.booking_code, phone:b.phone, local_id:b.local_id, passport_expiry_date:b.passport_expiry_date, passport_number: b.passport_number });
    for (const t of require('./bookingMembers').travellersOf(db, b.id))
      names.push({ name: t.full_name, phone:t.traveller_phone||t.phone, local_id:t.local_id, passport_expiry_date:t.passport_expiry_date, passport_number: t.passport_number, booking_code: b.booking_code });
  }
  return names;
}
function sheet(name, rows, keys) {
  return { name, rows, columns: keys.split(' ').map((key) => ({ key, label: key.replaceAll('_', ' ') })) };
}
function desk(p = {}) {
  const db = getDb(),
    { action, type } = p,
    id = Number(p.group_id),
    pid = Number(p.package_id);
  if (!Object.hasOwn(links.GROUPS, type)) throw Error('Choose a departure type.');
  const g = links.GROUPS[type];
  if (action === 'Options')
    return {
      groups: db
        .prepare(
          'SELECT id,' +
            (type === 'Tour' ? 'tour_name' : 'group_name') +
            ' AS name,total_seats FROM ' +
            g.parent +
            ' ORDER BY id DESC',
        )
        .all(),
      customers: db.prepare('SELECT id,full_name,phone FROM customers ORDER BY full_name').all(),
      packages: packages.optionsByType(type),
    };
  if (action === 'Versions')
    return db.prepare('SELECT * FROM package_versions WHERE package_id=? ORDER BY id DESC').all(pid);
  if (action === 'Duplicate') {
    const source = packages.get(pid);
    if (!label(p.name) || label(p.name) === source.package_name) throw Error('Enter a new package name.');
    return packages.create({ ...source, package_name: label(p.name) });
  }
  links.assertGroup(db, type, id);
  if (action === 'View') return report(db, type, id);
  if (action === 'Excel' || action === 'Manifest') {
    const r = report(db, type, id);
    const sheets =
      action === 'Manifest'
        ? [
            sheet(
              'Manifest',
              r.people.map((x) => ({
                ...x,
                room: x.room || (x.rooms || []).map((a) => a.hotel_name + ' ' + a.room_no).join(', '),
              })),
              type==='Tour'&&r.group.region==='Domestic'?'name local_id phone booking_code vehicle seat room':'name passport_number passport_expiry_date phone booking_code room' ,
            ),
          ]
        : [
            sheet(
              'Group profit',
              [{ ...r.summary, outstanding: r.outstanding }],
              'currency revenue supplierCost expenses profit outstanding',
            ),
            sheet(
              'Accounts',
              r.rows,
              'customer_name booking_code status total_price paid_amount customer_due refunded refund_due supplier_payable supplier_due',
            ),
          ];
    if(action==='Manifest'&&type==='Tour')sheets.push(sheet('Rooming and seats',r.allocations,'booking_id passenger vehicle seat room capacity flight guide'))
    return require('./excelExportService').saveWorkbook(sheets, type + '-' + id + '-' + action + '.xlsx');
  }
  if (action === 'Details') {
    const b = db
      .prepare('SELECT * FROM bookings WHERE group_type=? AND group_id=? AND id=?')
      .get(type, id, p.booking_id);
    if (!b) throw Error('Booking not found.');
    return {
      profit: profit.getByBooking(b.id),
      history: require('./cancellationService').history(b.id),
      supplier: db
        .prepare(
          'SELECT s.*,p.name FROM supplier_cancellation_settlements s JOIN suppliers p ON p.id=s.supplier_id WHERE s.booking_id=?',
        )
        .all(b.id),
      bills: db
        .prepare(
          'SELECT s.invoice_number,s.total,s.remaining_amount,p.name FROM supplier_invoices s JOIN suppliers p ON p.id=s.supplier_id WHERE s.booking_id=?',
        )
        .all(b.id),
    };
  }
  return db.transaction(() => {
    const group = db.prepare('SELECT * FROM ' + g.parent + ' WHERE id=? FOR UPDATE').get(id);
    if (!group) throw Error('Departure no longer available.');
    function log(details, booking = null, target = id) {
      db.prepare(
        'INSERT INTO departure_events(group_type,group_id,action,booking_id,actor,details) VALUES(?,?,?,?,?,?)',
      ).run(type, target, action, booking, actor(), JSON.stringify(details));
    }
    const closed = (gid) =>
      db
        .prepare(
          "SELECT action FROM departure_events WHERE group_type=? AND group_id=? AND action IN ('Close','Reopen') ORDER BY id DESC LIMIT 1",
        )
        .get(type, gid)?.action === 'Close';
    if (action === 'Reopen') {
      if (!closed(id) || !label(p.reason)) throw Error('Provide a reopening reason.');
      log({ reason: label(p.reason) });
      return true;
    }
    if (closed(id) && action !== 'Cleanup') throw Error('Reopen this departure first.');
    if(action==='Allocate'&&type==='Tour'){
      require('./planStore').allocate(db,id,p)
      log(p,p.booking_id);return true
    }
    if (action === 'Close') {
      const r = report(db, type, id);
      if (
        !r.rows.length ||
        r.rows.some((b) => !['Completed', 'Cancelled'].includes(b.status)) ||
        r.outstanding ||
        r.queue.length
      )
        throw Error('Complete bookings and clear dues, refunds and waiting list before closing.');
      log({ summary: r.summary, rows: r.rows });
      return true;
    }
    if (action === 'Cleanup') {
      releaseRooms(db, type, id);
      log({});
      return true;
    }
    if (action === 'Leader' && type !== 'Tour') {
      const result = label(p.name)
        ? ops.setLeader(type, id, { name: label(p.name), phone: label(p.phone) })
        : ops.clearLeader(type, id);
      log({ name: label(p.name) });
      return result;
    }
    if (action === 'Stop' && type === 'Hajj') {
      if (
        !['Mina', 'Arafat', 'Muzdalifah'].includes(p.site) ||
        !label(p.camp) ||
        !['Planned', 'Departed', 'Arrived', 'Completed'].includes(p.status)
      )
        throw Error('Check site, camp and status.');
      db.prepare(
        `INSERT INTO hajj_stops(group_id,site,camp,bus,depart,supervisor,status,notes) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(group_id,site,camp) DO UPDATE SET bus=excluded.bus,depart=excluded.depart,supervisor=excluded.supervisor,status=excluded.status,notes=excluded.notes`,
      ).run(
        id,
        p.site,
        label(p.camp),
        label(p.bus),
        label(p.depart),
        label(p.supervisor),
        p.status,
        label(p.notes),
      );
      log({ site: p.site, camp: label(p.camp), status: p.status });
      return true;
    }
    if (action === 'Remove wait') {
      if (
        !db
          .prepare('DELETE FROM departure_queue WHERE id=? AND group_type=? AND group_id=?')
          .run(p.queue_id, type, id).changes
      )
        throw Error('Refresh the queue.');
      log({ queue: p.queue_id });
      return true;
    }
    if (action === 'Transfer') {
      const to = Number(p.target),
        b = db
          .prepare('SELECT * FROM bookings WHERE id=? AND group_type=? AND group_id=? FOR UPDATE')
          .get(p.booking_id, type, id);
      if (!b || !active(b) || b.status === 'Completed' || to === id || !label(p.reason))
        throw Error('Select another departure and enter a reason.');
      const target = db.prepare('SELECT * FROM ' + g.parent + ' WHERE id=? FOR UPDATE').get(to);
      if (
        !target ||
        closed(to) ||
        (target.package_id && target.package_id !== packages.get(b.package_id).legacy_mirror_id)
      )
        throw Error('Choose an open departure of the same package.');
      if (
        (target.departure_date || target.start_date || b.departure_date) !== b.departure_date ||
        (target.return_date || target.end_date || b.return_date) !== b.return_date
      )
        throw Error('Different travel dates require cancellation and rebooking to preserve service dates.');
      require('./bookingService').update(b.id, { ...b, group_id: to }, true);
      const details = { from: id, to, reason: label(p.reason) };
      log(details, b.id);
      log(details, b.id, to);
      return true;
    }
    if (!['Wait', 'Quote', 'Sell'].includes(action)) throw Error('Unknown passenger operation.');
    db.prepare('SELECT id FROM packages WHERE id=? FOR UPDATE').get(pid);
    const pkg = packages.getForBooking(pid);
    if (pkg.package_type !== type || (group.package_id && group.package_id !== pkg.legacy_mirror_id))
      throw Error('Select the package linked to this group.');
    if (action === 'Wait') {
      if (
        db
          .prepare('SELECT id FROM ' + g.junction + ' WHERE ' + g.fk + '=? AND customer_id=?')
          .get(id, p.customer_id)
      )
        throw Error('Already travelling.');
      db.prepare('INSERT INTO departure_queue(group_type,group_id,customer_id,package_id) VALUES(?,?,?,?)').run(
        type,
        id,
        p.customer_id,
        pid,
      );
      log({ customer: p.customer_id });
      return true;
    }
    if (!pkg.components.length && pkg.supplier_cost > 0)
      throw Error('Allocate the package cost to its service components before selling.');
    const quote = rates.quote({...pkg,departure_date:group.departure_date||group.start_date||pkg.departure_date}, p.party);
    if (
      quote.some((x) => x.lap) &&
      !quote.some((x) => x.kind === 'Adult') &&
      !db
        .prepare(
          "SELECT id FROM bookings WHERE group_type=? AND group_id=? AND passenger_kind='Adult' AND status<>'Cancelled'",
        )
        .get(type, id)
    )
      throw Error('Book an accompanying adult before adding a lap infant.');
    if (quote.some((x) => !x.customer_id) || new Set(quote.map((x) => x.customer_id)).size !== quote.length)
      throw Error('Choose a different customer for each passenger.');
    if (p.replace) {
      const old = db
        .prepare(
          "SELECT * FROM bookings WHERE group_type=? AND group_id=? AND id=? AND status='Cancelled' AND party_ref IS NOT NULL FOR UPDATE",
        )
        .get(type, id, p.replace);
      if (!old || old.package_id !== pid || quote.length !== 1 || old.customer_id === quote[0].customer_id)
        throw Error('Choose a different passenger for the original package.');
      const snapshot = JSON.parse(old.package_snapshot);
      if (snapshot.sale_basis === 'Total') quote[0].price = old.total_price;
      if (snapshot.cost_basis === 'Total') {
        quote[0].components = snapshot.components;
        quote[0].cost = snapshot.estimated_cost;
      }
    }
    // Keep each passenger linked to the shared service, charge its cost once.
    const held = new Set(db.prepare('SELECT service_key FROM shared_operations WHERE group_type=? AND group_id=?').all(type,id).map(s=>s.service_key));
    for(const x of quote) {
      x.cost=round2(x.components.reduce((sum,c)=>{
        if(c.shared && held.has(c.shared))return sum;
        if(c.shared)held.add(c.shared);
        return sum+c.cost;
      },0));
    }
    const token = require('node:crypto')
      .createHash('sha256')
      .update(
        JSON.stringify([
          id,
          pid,
          quote,
          p.replace || null,
          group.departure_date,
          group.return_date,
          group.start_date,
          group.end_date,
          pkg.departure_date,
          pkg.return_date,
        ]),
      )
      .digest('hex');
    if (action === 'Quote') return { token, rows: quote.map(({ components, ...x }) => x) };
    if (token !== p.token) throw Error('Review the latest prices before confirming.');
    let ref = require('node:crypto').randomUUID();
    if (p.replace) {
      const old = db
        .prepare(
          "SELECT * FROM bookings WHERE group_type=? AND group_id=? AND id=? AND status='Cancelled' AND party_ref IS NOT NULL FOR UPDATE",
        )
        .get(type, id, p.replace);
      if (
        !old ||
        old.package_id !== pid ||
        quote.length !== 1 ||
        !label(p.reason) ||
        db
          .prepare("SELECT id FROM departure_events WHERE action='Sell' AND details->>'replaces'=?")
          .get(String(old.id))
      )
        throw Error('Check original passenger, package and replacement reason.');
      ref = old.party_ref;
    }
    const ids = [];
    for (const x of quote) {
      if (
        db
          .prepare('SELECT id FROM ' + g.junction + ' WHERE ' + g.fk + '=? AND customer_id=?')
          .get(id, x.customer_id)
      )
        throw Error('Passenger already in this group.');
      const b = require('./bookingService').create(
        {
          customer_id: x.customer_id,
          group_type: type,
          group_id: id,
          package_id: pid,
          number_of_passengers: 1,
          departure_date: group.departure_date || group.start_date,
          return_date: group.return_date || group.end_date,
          status: 'Confirmed',
          total_price: x.price,
          notes: 'Party ' + ref + ' · ' + x.kind + ' ' + x.sharing,
        },
        { ...x, ref },
      );
      if (x.price > 0) require('./invoiceService').createFromBooking(b.id);
      db.prepare('DELETE FROM departure_queue WHERE group_type=? AND group_id=? AND customer_id=?').run(
        type,
        id,
        x.customer_id,
      );
      log(
        { party: ref, replaces: p.replace || null, reason: label(p.reason), price: x.price, cost: x.cost },
        b.id,
      );
      ids.push(b.id);
    }
    return ids;
  })();
}
module.exports = { desk, releaseRooms };
