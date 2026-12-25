const { getDb } = require('../../src/database/db');
const currencyService = require('./currencyService');
const autoWork = require('./workflowAutomation');
const groupLink = require('./groupBookingLink');
const travellerService = require('./travellerService');
const bookingMembers = require('./bookingMembers');
const commissionService = require('./commissionService');
const packageService = require('./packageService');
const flightService = require('./flightService');
const hotelService = require('./hotelService');
const visaService = require('./visaService');
const transportationService = require('./transportationService');
const otherServiceService = require('./otherServiceService');

function manualRegion(payload, hasSnapshot) {
  if (hasSnapshot || payload.package_id || payload.group_id || !['Hotel','Flight','Transportation','Tour','Custom'].includes(payload.booking_type)) return null;
  const region = payload.manual_travel_region || null;
  if (region && !['Domestic','International'].includes(region)) throw Error('Choose a valid travel region.');
  return region;
}

const BOOKING_TYPES = ['Umrah', 'Hajj', 'Tour', 'Flight', 'Hotel', 'Visa', 'Transportation', 'Custom'];
const STATUSES = ['Inquiry', 'Pending', 'Confirmed', 'Cancelled', 'Completed'];

// Booking types that currently have a real package/reference table to pick
// from. The rest (Flight/Hotel/Visa/Transportation) get their own reference
// tables in Phase 7 - until then reference_id is simply left blank.
const REFERENCE_TABLES = {
  Umrah: { table: 'umrah_packages', labelCol: 'package_name' },
  Hajj: { table: 'hajj_packages', labelCol: 'package_name' },
  Tour: { table: 'tours', labelCol: 'tour_name' }
};

function validate(payload) {
  if (!payload.customer_id) throw new Error('A customer must be selected.');
  if (!payload.booking_type || !BOOKING_TYPES.includes(payload.booking_type)) {
    throw new Error('Please select a valid booking type.');
  }
  if (payload.status && !STATUSES.includes(payload.status)) {
    throw new Error('Please select a valid booking status.');
  }
  const total = Number(payload.total_price || 0);
  const paid = Number(payload.paid_amount || 0);
  if (![total,paid].every(Number.isFinite)) throw Error('Enter valid booking amounts.');
  const count=Number(payload.number_of_passengers ?? 1);
  if(!Number.isSafeInteger(count)||count<1)throw Error('Passenger count must be a positive whole number.');
  if(payload.group_id && payload.group_type!==payload.booking_type)throw Error('Choose a group matching the booking type.');
  if (total < 0 || paid < 0) throw new Error('Amounts cannot be negative.');
  if (paid > total) throw new Error('Paid amount cannot exceed the total price.');
  if (payload.departure_date && payload.return_date && new Date(payload.return_date) < new Date(payload.departure_date)) {
    throw new Error('Return date cannot be before the departure date.');
  }
  if (payload.group_id && !groupLink.GROUPS[payload.group_type]) throw new Error('Group type must be Umrah, Hajj or Tour.');
}

function nextBookingCode(db) {
  const last = db.prepare("SELECT booking_code FROM bookings ORDER BY id DESC LIMIT 1").get();
  let nextNum = 1;
  if (last?.booking_code) {
    const match = last.booking_code.match(/(\d+)$/);
    if (match) nextNum = parseInt(match[1], 10) + 1;
  }
  return `BK-${String(nextNum).padStart(6, '0')}`;
}

function getReferenceOptions(type) {
  const ref = REFERENCE_TABLES[type];
  if (!ref) return [];
  const db = getDb();
  return db.prepare(`SELECT id, ${ref.labelCol} AS label FROM ${ref.table} ORDER BY ${ref.labelCol}`).all();
}

// ---------------------------------------------------------------------------
// Central package integration.
//
// A booking can be created directly from a central Package (Umrah/Hajj/Tour/
// Custom - see packageService). When it is, this:
//   1. freezes a JSON snapshot of the package + its components onto the
//      booking, so a later edit to the master package never silently
//      changes a booking that was already sold, and
//   2. auto-creates the matching booking-level service rows (flights,
//      visa, hotels, transportation, other services) so nobody has to
//      manually re-type the same package contents on every service page.
// ---------------------------------------------------------------------------

function packageOptions(packageType) {
  return packageService.optionsByType(packageType);
}

function buildPackageSnapshot(pkg) {
  return JSON.stringify({
    season_supplement:pkg.supplement,quoted_count:pkg.quoted_count,departure_date:pkg.departure_date,return_date:pkg.return_date,terms:pkg.description,discount:pkg.discount,
    sale_basis:pkg.sale_basis,cost_basis:pkg.cost_basis,fares:pkg.fares,
    package_id: pkg.id,
    package_name: pkg.package_name,
    package_type: pkg.package_type,
    destination: pkg.destination,
    duration: pkg.duration,
    package_price: pkg.package_price,
    estimated_cost: pkg.estimated_cost,
    estimated_profit: pkg.estimated_profit,
    currency: currencyService.getCurrency(),
    components: pkg.components.map((c) => ({
      component_id:c.component_id,component_type: c.component_type,shared:c.shared,sharedCost:c.sharedCost,linked:c.linked,basis:c.basis,units:c.units,service_date:c.service_date,
      nights: c.nights,
      description: c.description,
      cost: c.cost,
      selling_price: c.selling_price,
      supplier_id: c.supplier_id,
      supplier_name: c.supplier_name
    })),
    snapshotted_at: new Date().toISOString()
  });
}

// Creates one booking-level service row per package component, in whichever
// table that component type belongs to (see packageService.COMPONENT_TYPE_GROUPS).
// Collect errors for the caller so the booking transaction can roll back as a unit.
function createServicesFromPackage(bookingId, customerId, pkg) {
  const created = { flights: 0, hotels: 0, visa: 0, transportation: 0, otherServices: 0, skipped: [] };

  for (const comp of pkg.components) {
    if(comp.linked)continue;
    const group = packageService.COMPONENT_TYPE_GROUPS[comp.component_type];
    if (!group) { created.skipped.push(comp.component_type); continue; }

    try {
      const shared = {
        booking_id: bookingId,
        supplier_id: comp.supplier_id || null,
        package_component_id: comp.id,
        notes: comp.description || null
      };

      if (group.table === 'flights') {
        comp.operation=flightService.create({
          ...shared,
          flight_number: comp.description || `${comp.component_type} (TBA)`,
          cost: comp.cost,
          selling_price: comp.selling_price,
          status: 'Pending'
        });
        created.flights += 1;
      } else if (group.table === 'hotels') {
        comp.operation=hotelService.create({
          ...shared,
          status:'Pending',hotel_name: comp.description || comp.component_type,
          number_of_nights: comp.nights ?? 1,
          cost: comp.cost,
          selling_price: comp.selling_price
        });
        created.hotels += 1;
      } else if (group.table === 'visa_applications') {
        comp.operation=visaService.create({
          ...shared,
          customer_id: customerId,
          country: comp.description || 'To be confirmed',
          cost: comp.cost,
          selling_price: comp.selling_price,
          status: 'Documents Pending'
        });
        created.visa += 1;
      } else if (group.table === 'transportation') {
        comp.operation=transportationService.create({
          ...shared,
          pickup_date:comp.service_date,transport_type:comp.component_type,
          pickup_location: comp.description || comp.component_type,
          cost: comp.cost,
          selling_price: comp.selling_price,
          status: 'Scheduled'
        });
        created.transportation += 1;
      } else if (group.table === 'other_services') {
        comp.operation=otherServiceService.create({
          ...shared,
          status:'Pending',service_date:comp.service_date,service_type: group.serviceType,
          customer_id: customerId,
          description: comp.description || comp.component_type,
          cost: comp.cost,
          selling_price: comp.selling_price
        });
        created.otherServices += 1;
      }
    } catch (err) {
      created.skipped.push(`${comp.component_type} (${err.message})`);
    }
  }

  return created;
}

// A payout reduces net receipts, but it never reopens the original sale.
// Use the same net cancellation charge as the register, without changing stored payment history.
function withCancellationBalances(db,rows){
  const cancelled=rows.filter(b=>b.status==='Cancelled');
  if(!cancelled.length)return rows;
  const ids=cancelled.map(b=>b.id);
  const balances=db.prepare(`SELECT bc.booking_id,bc.customer_charge,
      COALESCE((SELECT SUM(n.amount) FROM invoices i JOIN credit_notes n ON n.invoice_id=i.id
        WHERE i.booking_id=bc.booking_id AND n.party_type='customer' AND n.note_type='Credit'
        AND n.status='Active' AND NOT EXISTS (SELECT 1 FROM cancellation_credit_notes l WHERE l.credit_note_id=n.id)),0) AS credits
    FROM booking_cancellations bc WHERE COALESCE(bc.status,'Active')='Active'
      AND bc.booking_id IN (${ids.map(()=>'?').join(',')}) ORDER BY bc.id`).all(...ids);
  const active=new Map(balances.map(r=>[r.booking_id,r]));
  const money=require('./money');
  for(const b of cancelled){
    const row=active.get(b.id);
    b.remaining_amount=row?Math.max(0,money.sub(row.customer_charge,Math.max(0,money.sub(b.paid_amount,row.credits)))):0;
  }
  return rows;
}

function list({ search = '', status = 'All', type = 'All', destination = null, dateField = 'booking_date', dateFrom = null, dateTo = null, page = 1, pageSize = 15 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};

  if (search && search.trim()) {
    conditions.push(`(b.booking_code LIKE @q OR c.full_name LIKE @q)`);
    params.q = `%${search.trim()}%`;
  }
  if (status && status !== 'All') {
    conditions.push('b.status = @status');
    params.status = status;
  }
  if (type && type !== 'All') {
    conditions.push('b.booking_type = @type');
    params.type = type;
  }
  if (destination) {
    conditions.push('b.destination LIKE @destination');
    params.destination = `%${destination}%`;
  }
  const validDateFields = ['booking_date', 'departure_date', 'return_date', 'created_at'];
  const col = validDateFields.includes(dateField) ? dateField : 'booking_date';
  if (dateFrom) { conditions.push(`date(b.${col}) >= date(@dateFrom)`); params.dateFrom = dateFrom; }
  if (dateTo) { conditions.push(`date(b.${col}) <= date(@dateTo)`); params.dateTo = dateTo; }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const total = db
    .prepare(`SELECT COUNT(*) AS c FROM bookings b JOIN customers c ON c.id = b.customer_id ${where}`)
    .get(params).c;

  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT b.*, c.full_name AS customer_name,
        (CASE b.group_type WHEN 'Umrah' THEN (SELECT group_name FROM umrah_groups WHERE id = b.group_id)
          WHEN 'Hajj' THEN (SELECT group_name FROM hajj_groups WHERE id = b.group_id)
          WHEN 'Tour' THEN (SELECT tour_name FROM tours WHERE id = b.group_id) END) AS group_name,
        0 AS travellers_count, NULL AS traveller_names
       FROM bookings b JOIN customers c ON c.id = b.customer_id
       ${where}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  // "named" = the people entered as travellers, the holder counted once (and only when they travel)
  for (const r of rows) {
    const people = bookingMembers.passengersOf(db, r.id);
    r.travellers_count = people.length;
    r.traveller_names = people.map((t) => t.full_name).join(', ');
  }
  return { rows:withCancellationBalances(db,rows), total, page, pageSize };
}

function get(id) {
  const db = getDb();
  const booking = db
    .prepare(
      `SELECT b.*, c.full_name AS customer_name, c.phone AS customer_phone,
        (CASE b.group_type WHEN 'Umrah' THEN (SELECT group_name FROM umrah_groups WHERE id = b.group_id)
          WHEN 'Hajj' THEN (SELECT group_name FROM hajj_groups WHERE id = b.group_id)
          WHEN 'Tour' THEN (SELECT tour_name FROM tours WHERE id = b.group_id) END) AS group_name
       FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?`
    )
    .get(id);
  if (!booking) throw new Error('Booking not found.');

  let referenceLabel = null;
  const ref = REFERENCE_TABLES[booking.booking_type];
  if (ref && booking.reference_id) {
    const row = db.prepare(`SELECT ${ref.labelCol} AS label FROM ${ref.table} WHERE id = ?`).get(booking.reference_id);
    referenceLabel = row?.label || null;
  }

  withCancellationBalances(db,[booking]);
  return { ...booking, referenceLabel };
}

function listByCustomer(customerId) {
  const db = getDb();
  return withCancellationBalances(db,db
    .prepare(`SELECT * FROM bookings WHERE customer_id = ? ORDER BY created_at DESC`)
    .all(customerId));
}

function create(payload,allocation=null){
 const db=getDb()
 return db.transaction(()=>{
   const key=payload.request_key
   if(key){
    if(!/^[a-f0-9-]{36}$/i.test(key))throw Error('Check request identifier.')
    db.prepare('SELECT id FROM customers WHERE id=? FOR UPDATE').get(payload.customer_id)
    const old=db.prepare('SELECT id,booking_code,request_body FROM bookings WHERE request_key=?').get(key)
    if(old){
      if(old.request_body!==require("node:crypto").createHash("sha256").update(JSON.stringify(payload)).digest("hex"))throw Error('Request was already used. Reopen the booking.')
      return {id:old.id,bookingCode:old.booking_code}
    }
   }
   const res=createInside(payload,allocation)
   if(key)db.prepare('UPDATE bookings SET request_key=?,request_body=? WHERE id=?').run(key,require("node:crypto").createHash("sha256").update(JSON.stringify(payload)).digest("hex"),res.id)
   return res
 })()
}
function createInside(payload, allocation=null) {
  if (Number(payload.paid_amount)>0) require('./paymentMethod').assertCompatible(payload.account_type,payload.payment_method);
  // A package pre-fills booking_type/destination/dates when the caller
  // didn't set them explicitly, so validate() needs to see the merged
  // payload rather than the raw one.
  let pkg = null;
  if(payload.group_type==='Tour'&&payload.group_id){
    const db=getDb(),tour=db.prepare('SELECT * FROM tours WHERE id=? FOR UPDATE').get(payload.group_id)
    if(!tour||['Cancelled','Arrived'].includes(tour.travel_stage))throw Error('Choose an open tour.')
    if(!payload.package_id&&payload.use_tour){
      const costing=require('./tourCostingService').list(tour.id)
      if(!costing.components.length)throw Error('Add tour costing lines first.')
      const components=costing.components.map(c=>({...c,id:null,component_type:({Guide:'Tour Guide',Other:'Other Services'})[c.component_type]||c.component_type}))
      if(tour.region==='Domestic'&&components.some(c=>c.component_type==='Visa'||c.component_type==='International Flight'))throw Error('Review international services on this domestic departure.')
      pkg={id:null,package_type:'Tour',package_name:tour.tour_name,description:tour.description,destination:tour.destination,departure_date:tour.start_date,return_date:tour.end_date,selling_price:costing.effective_price,sale_basis:'Person',components,fares:{plan:{region:tour.region||'International',style:tour.travel_style,rate:1,currency:currencyService.getCurrency(),route:tour.route_cities,lines:costing.components.map(c=>({basis:c.fixed_cost?'Fixed group':'Passenger',key:'tour-'+c.id}))}}}
      payload={...payload,booking_type:'Tour',destination:payload.destination||tour.destination}
    }
  }
  if (payload.package_id||pkg) {
    pkg = pkg||packageService.getForBooking(payload.package_id);
    // An agent's booking starts from that agent's own price for the package (price list), not the list price. A price typed by the
    // caller always wins, and a missing / unknown agent simply falls back to the list price.
    let agentRule=false
    let defaultPrice = pkg.package_price ?? 0;
    if (payload.agent_id) {
      try { const result=require('./agentPriceService').resolve(payload.agent_id, pkg.id);defaultPrice=result.price;agentRule=result.source!=='list price' } catch (_) { /* list price */ }
    }
    if(pkg.fares?.plan&&payload.booking_type&&payload.booking_type!==pkg.package_type)throw Error('Choose a matching package type.')
    const pax=Number(payload.number_of_passengers??1);
    if(pkg.sale_basis==='Person')defaultPrice=require('./money').round2(defaultPrice*pax);
    if(pkg.fares?.plan&&!allocation?.components){
      const x=require('./estimate.mjs').estimate({...pkg,departure_date:payload.departure_date||pkg.departure_date},pax,allocation?.party,payload.extras||[])
      pkg.components=x.components;pkg.estimated_cost=x.cost;pkg.discount=x.discount;pkg.supplement=x.supplement
      if(!agentRule)defaultPrice=x.sales
    }else if(allocation?.components){
      pkg.components=allocation.components;
      pkg.estimated_cost=allocation.cost;
      pkg.package_price=allocation.price;pkg.supplement=allocation.supplement;pkg.discount=allocation.discount;
    }else if(pkg.cost_basis==='Person'){
      pkg.components=pkg.components.map(c=>({...c,cost:require('./money').round2(c.cost*pax)}));
      pkg.estimated_cost=require('./money').round2(pkg.estimated_cost*pax);
    }
    require('./planStore').claim(getDb(),payload,pkg)
    if(!allocation?.components)pkg.package_price=defaultPrice;
    if(pkg.fares?.plan){
      pkg.components.forEach((c,i)=>{c.originalIndex=i;c.component_id=c.id||null})
      pkg.quoted_count=pax
      pkg.package_price=payload.total_price==null||payload.total_price===''?defaultPrice:Number(payload.total_price)
      pkg.departure_date=payload.departure_date||pkg.departure_date;pkg.return_date=payload.return_date||pkg.return_date
    }
    pkg.estimated_profit=require('./money').sub(payload.total_price==null||payload.total_price===''?defaultPrice:payload.total_price,pkg.estimated_cost);
    payload = {
      ...payload,
      booking_type: payload.booking_type || pkg.package_type,
      departure_date:payload.departure_date || pkg.departure_date,
      return_date:payload.return_date || pkg.return_date,
      total_price: payload.total_price === '' ? defaultPrice : payload.total_price ?? defaultPrice
    };
    if (payload.booking_type !== pkg.package_type && pkg.package_type !== 'Custom') {
      throw new Error(`This package is a ${pkg.package_type} package and cannot be used for a ${payload.booking_type} booking.`);
    }
  }

  validate(payload);
  const db = getDb();

  const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(payload.customer_id);
  if (!customer) throw new Error('Selected customer does not exist.');

  const total = Number(payload.total_price || 0);
  const paid = Number(payload.paid_amount || 0);
  const bookingCode = nextBookingCode(db);

  const tx = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO bookings (
          booking_code, customer_id, booking_type, reference_id, package_id, package_snapshot, destination,
          departure_date, return_date, number_of_passengers, total_price, paid_amount, remaining_amount, status, notes, agent_id,
          group_type, group_id, currency
        ) VALUES (@booking_code, @customer_id, @booking_type, @reference_id, @package_id, @package_snapshot, @destination,
          @departure_date, @return_date, @number_of_passengers, @total_price, @paid_amount, @remaining_amount, @status, @notes, @agent_id,
          @group_type, @group_id, @currency)`
      )
      .run({
        currency: currencyService.getCurrency(db),
        booking_code: bookingCode,
        customer_id: payload.customer_id,
        booking_type: payload.booking_type,
        reference_id: payload.reference_id || null,
        package_id: pkg ? pkg.id : null,
        package_snapshot: pkg ? buildPackageSnapshot(pkg) : null,
        destination: payload.destination || (pkg && pkg.destination) || null,
        departure_date: payload.departure_date || (pkg && pkg.departure_date) || null,
        return_date: payload.return_date || (pkg && pkg.return_date) || null,
        number_of_passengers: payload.number_of_passengers || 1,
        total_price: total,
        paid_amount: 0,
        remaining_amount: total,
        status: payload.status || 'Inquiry',
        notes: payload.notes || null,
        agent_id: payload.agent_id || null,
        group_type: payload.group_id ? payload.group_type : null,
        group_id: payload.group_id ? Number(payload.group_id) : null
      });

    const bookingId = result.lastInsertRowid;

    const region = manualRegion(payload, !!pkg);
    if (region) db.prepare('UPDATE bookings SET manual_travel_region=? WHERE id=?').run(region,bookingId);
    if(payload.entry_verified===true)db.prepare('UPDATE bookings SET entry_verified=true WHERE id=?').run(bookingId)
    if(allocation)db.prepare('UPDATE bookings SET lap_infants=?,party_ref=?,passenger_kind=?,sharing=? WHERE id=?')
      .run(allocation.lap,allocation.ref,allocation.kind,allocation.sharing,bookingId);
    if (paid>0) require('./paymentService').create({booking_id:bookingId,customer_id:Number(payload.customer_id),
      account_type:payload.account_type,account_id:payload.account_id,
      payment_method:payload.account_type==='Cash'?'Cash':'Bank Transfer',payment_type:'Partial',amount:paid,notes:'Booking receipt'});

    const rep=require('./sessionService').current()?.staffUuid;
    if(rep) db.prepare('INSERT INTO booking_agents(booking_id,staff) VALUES(?,?)').run(bookingId,rep);
    groupLink.sync(db, bookingId); // reserve the seats in the chosen group (refused when a Hajj group is full)
    autoWork.onBookingSaved(db, bookingId); // documents task, visa / ticketing deadlines, balance and briefing tasks
    if (payload.agent_id) {
      if (!db.prepare('SELECT id FROM agents WHERE id = ?').get(payload.agent_id)) throw new Error('Selected agent does not exist.');
      commissionService.syncForBooking(db, bookingId);
    }

    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Booking Created', 'booking', ?, ?)`
    ).run(bookingId, `Booking ${bookingCode} created` + (pkg ? ` from package "${pkg.package_name}"` : ''));

    let servicesCreated = null;
    if (pkg) {
      servicesCreated = createServicesFromPackage(bookingId, payload.customer_id, pkg);
      if(pkg.fares?.plan){
        require('./planStore').register(db,payload,pkg,bookingId)
        for(const [position,c] of pkg.components.entries())if(c.operation?.id)db.prepare('INSERT INTO travel_lines(booking_id,position,operation_id) VALUES(?,?,?)').run(bookingId,position,c.operation.id)
      }
      if (servicesCreated.skipped.length) throw Error('Booking was not saved. Check package services: '+servicesCreated.skipped.join(', '));
      db.prepare(
        `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Booking Services Auto-Created', 'booking', ?, ?)`
      ).run(
        bookingId,
        `Flights:${servicesCreated.flights} Hotels:${servicesCreated.hotels} Visa:${servicesCreated.visa} ` +
          `Transport:${servicesCreated.transportation} Other:${servicesCreated.otherServices}` +
          (servicesCreated.skipped.length ? ` Skipped:${servicesCreated.skipped.join('; ')}` : '')
      );
    }

    return { id: bookingId, bookingCode, servicesCreated };
  });

  return tx();
}

function update(id, payload, transfer=false) {
  if(payload?.travelChange)return require('./travelChanges').amend(id,payload.travelChange,createServicesFromPackage)
  validate(payload);
  const db = getDb();
  const existing = db.prepare('SELECT id, customer_id, agent_id, paid_amount, group_type, group_id, status, party_ref, total_price, departure_date, return_date FROM bookings WHERE id = ?').get(id);
  if (!existing) throw new Error('Booking not found.');

  // Only creation accepts an opening balance. Later edits must preserve receipts and applied advances.
  const hasPayments = !!db.prepare(
    `SELECT 1 FROM payments WHERE booking_id = ? OR invoice_id IN (SELECT id FROM invoices WHERE booking_id = ?) LIMIT 1`
  ).get(id, id);

  if ((hasPayments || existing.paid_amount>0 || db.prepare('SELECT id FROM invoices WHERE booking_id=? LIMIT 1').get(id)) && Number(payload.customer_id)!==Number(existing.customer_id))
    throw Error('Cannot change the customer after invoicing or recording a payment.');
  // Older callers (and any screen that doesn't send agent_id) must not wipe the agent: only an explicit
  // agent_id key - including null/'' to clear it - changes it.
  const agentProvided = Object.prototype.hasOwnProperty.call(payload, 'agent_id');
  // Same rule for the group: only an explicit group_id key (including ''/null to leave the group) changes it.
  const groupProvided = Object.prototype.hasOwnProperty.call(payload, 'group_id');
  const nextGroupId = groupProvided ? (payload.group_id ? Number(payload.group_id) : null) : existing.group_id;
  const nextGroupType = nextGroupId ? (groupProvided ? payload.group_type : existing.group_type) : null;
  if(existing.party_ref){
    if(Number(payload.number_of_passengers)!==1||Number(payload.total_price)!==existing.total_price||Number(payload.customer_id)!==existing.customer_id||
       (!transfer&&nextGroupId!==existing.group_id)||nextGroupType!==existing.group_type)
      throw Error('Individual passenger sale. Use Passenger desk to transfer or cancel. Original price and customer are fixed.');
    if(existing.status==='Cancelled'&&payload.status!=='Cancelled'&&db.prepare("SELECT id FROM departure_events WHERE action='Sell' AND details->>'replaces'=?").get(String(id)))
      throw Error('This passenger has been replaced. Review the replacement before restoring.');
  }
  if(nextGroupId && nextGroupType!==payload.booking_type)throw Error('Choose a group matching the booking type.');
  if (nextGroupId && !groupLink.GROUPS[nextGroupType]) throw new Error('Group type must be Umrah, Hajj or Tour.');
  const nextAgent = agentProvided ? (payload.agent_id ? Number(payload.agent_id) : null) : existing.agent_id;
  if (nextAgent && !db.prepare('SELECT id FROM agents WHERE id = ?').get(nextAgent)) throw new Error('Selected agent does not exist.');

  const total = Number(payload.total_price || 0);
  const paid = Number(existing.paid_amount || 0);
  if (total + 0.005 < paid) {
    throw new Error(`Total price cannot be lower than the ${paid} already received on this booking.`);
  }

  // Moving a booking OUT of Cancelled (status edit or restore): reverse its cancellation properly - void the credit notes that cleared
  // its invoice, keep the cancellation record as Reversed. Done inside the same transaction, so a refusal leaves the booking untouched.
  const leavingCancelled = existing.status === 'Cancelled' && (payload.status || 'Inquiry') !== 'Cancelled';
  let restoreInfo = null;
  let paidNow = paid;

  const tx = db.transaction(() => {
  const prior=db.prepare('SELECT * FROM bookings WHERE id=? FOR UPDATE').get(id)
  const sold=prior.package_snapshot&&JSON.parse(prior.package_snapshot)
  if(sold?.components?.some(c=>c.shared)&&(nextGroupId!==prior.group_id||nextGroupType!==prior.group_type)){
    if(prior.group_id||leavingCancelled||payload.status==='Cancelled')throw Error('Shared service requires departure review before moving.')
    require('./planStore').attach(db,{...prior,group_id:nextGroupId,group_type:nextGroupType},sold)
  }
  if(prior.group_id!==nextGroupId||prior.number_of_passengers!==Number(payload.number_of_passengers||1)){
    if(db.prepare('SELECT 1 FROM travel_allocations WHERE booking_id=?').get(id))throw Error('Release allocated seats and rooms first.')
  }
  if(sold?.fares?.plan&&prior.status!=='Cancelled'&&payload.status!=='Cancelled'){
    if(payload.booking_type!==prior.booking_type)throw Error('Sold package type cannot change.')
    if(Number(payload.total_price)!==Number(prior.total_price)&&db.prepare("SELECT 1 FROM invoices WHERE booking_id=? AND status<>'Cancelled'").get(id))throw Error('Adjust posted charges through the invoice or credit workflow.')
    if(prior.number_of_passengers!==Number(payload.number_of_passengers)){
      require('./planStore').resize(db,prior,sold,Number(payload.number_of_passengers))
    }
  }
  const region = manualRegion({...payload,manual_travel_region:payload.manual_travel_region===undefined?prior.manual_travel_region:payload.manual_travel_region},!!prior.package_snapshot)
  if(region!==prior.manual_travel_region) {
    if(region==='Domestic' && db.prepare("SELECT 1 FROM visa_applications WHERE booking_id=? AND status<>'Cancelled' LIMIT 1").get(id)) throw Error('Review the existing visa before changing to domestic travel.');
    db.prepare('UPDATE bookings SET manual_travel_region=? WHERE id=?').run(region,id)
  }
  if(region!==prior.manual_travel_region||prior.status!==payload.status||prior.customer_id!==payload.customer_id||
     prior.departure_date!==(payload.departure_date||null)||prior.return_date!==(payload.return_date||null)||
     prior.group_id!==nextGroupId||prior.number_of_passengers!==Number(payload.number_of_passengers||1)||
     (payload.entry_verified!==undefined&&!!prior.entry_verified!==!!payload.entry_verified)){
    db.prepare('UPDATE bookings SET ready_at=NULL,ready_override_reason=NULL WHERE id=?').run(id)
  }
  if(payload.entry_verified!==undefined)db.prepare('UPDATE bookings SET entry_verified=? WHERE id=?').run(payload.entry_verified===true,id)
  if (existing.status !== 'Cancelled' && payload.status === 'Cancelled') require('./cancellationService').cancelServiceLines(db, id, null);
  if (leavingCancelled) {
    if(sold?.components?.some(c=>c.shared))require('./planStore').restore(db,prior,sold)
    restoreInfo = require('./cancellationService').onRestore(db, id, { userId: payload.restored_by || null, reason: payload.restore_reason || null });
    // the restore re-opened the invoice and fixed paid_amount; the figure read before it is stale
    if (hasPayments) paidNow = Number(db.prepare('SELECT paid_amount FROM bookings WHERE id = ?').get(id).paid_amount || 0);
  }
  db.prepare(
    `UPDATE bookings SET
      customer_id = @customer_id, booking_type = @booking_type, reference_id = @reference_id, destination = @destination,
      departure_date = @departure_date, return_date = @return_date,
      number_of_passengers = @number_of_passengers, total_price = @total_price,
      paid_amount = @paid_amount, remaining_amount = @remaining_amount, status = @status,
      notes = @notes, agent_id = @agent_id, group_type = @group_type, group_id = @group_id, updated_at = datetime('now')
     WHERE id = @id`
  ).run({
    id,
    agent_id: nextAgent,
    group_type: nextGroupType,
    group_id: nextGroupId,
    customer_id: payload.customer_id,
    booking_type: payload.booking_type,
    reference_id: payload.reference_id || null,
    destination: payload.destination || null,
    departure_date: payload.departure_date || null,
    return_date: payload.return_date || null,
    number_of_passengers: payload.number_of_passengers || 1,
    total_price: total,
    paid_amount: paidNow,
    remaining_amount: require('./money').sub(total,paidNow),
    status: payload.status || 'Inquiry',
    notes: payload.notes || null
  });

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Booking Updated', 'booking', ?, ?)`
  ).run(id, `Booking #${id} updated`);

  commissionService.syncForBooking(db, id, { previousAgentId: existing.agent_id });
  groupLink.sync(db, id); // seats follow the group, passenger count and status (Cancelled frees them)
  autoWork.onBookingSaved(db, id);
  });
  tx();

  return { success: true, ...(restoreInfo && restoreInfo.notice ? { notice: restoreInfo.notice } : {}) };
}

function remove(id) {
  const db = getDb();
  if(db.prepare('SELECT id FROM bookings WHERE id=? AND party_ref IS NOT NULL').get(id))throw Error('Cancel the individual passenger to preserve the party history.');
  const invoiceCount = db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE booking_id = ?').get(id).c;
  if (invoiceCount > 0) {
    throw new Error('This booking has invoices linked to it and cannot be deleted. Cancel it instead.');
  }
  if (db.prepare('SELECT 1 FROM quotations WHERE converted_booking_id = ? OR booking_id = ? LIMIT 1').get(id, id)) {
    throw new Error('This booking is linked to a quotation. Cancel the booking instead.');
  }
  const booking = db.prepare('SELECT booking_code FROM bookings WHERE id = ?').get(id);
  db.transaction(() => {
    groupLink.release(db, id); // its seats go back to the group before the booking disappears
    autoWork.purge(db, { bookingId: id });
    db.prepare('DELETE FROM bookings WHERE id = ?').run(id);
    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Record Deleted', 'booking', ?, ?)`
    ).run(id, `Booking ${booking?.booking_code || id} deleted`);
  })();
  return { success: true };
}

/**
 * Legacy customer-based "passengers" API, kept so older callers keep working. There is ONE passenger list per booking
 * now - the named travellers - so this is a thin layer over it: adding a customer finds (or creates) that customer's
 * traveller record and puts it on the booking. The old booking_passengers table is no longer written.
 */
const passengers = {
  /** The OTHER people on the booking (the holder is the lead, not a passenger row). */
  list(bookingId) {
    const db = getDb();
    return bookingMembers.travellersOf(db, bookingId).map((t) => {
      const c = t.customer_id ? db.prepare('SELECT phone FROM customers WHERE id = ?').get(t.customer_id) : null;
      return { membership_id: t.membership_id, notes: t.booking_notes, traveller_id: t.id, customer_id: t.customer_id, full_name: t.full_name, phone: c ? c.phone : null, passport_number: t.passport_number };
    }).sort((a, b) => String(a.full_name).localeCompare(String(b.full_name)));
  },
  add(bookingId, customerId, notes) {
    const db = getDb();
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
    if (!c) throw new Error('Customer not found.');
    const b = db.prepare('SELECT customer_id FROM bookings WHERE id = ?').get(bookingId);
    // the booking holder is already on the booking as the lead: nothing to add (and never a second entry)
    if (b && b.customer_id === c.id) {
      // naming the holder as a passenger = the holder travels: counted once, from the customer record
      db.prepare('INSERT OR IGNORE INTO traveller_lead_listing (customer_id) VALUES (?)').run(c.id);
      require('./bookingHeadcount').raiseToNamed(db, bookingId);
      return { success: true, lead: true };
    }
    return db.transaction(() => {
      let t = db.prepare('SELECT id FROM travellers WHERE customer_id = ? AND lower(full_name) = lower(?) ORDER BY id LIMIT 1').get(customerId, c.full_name);
      if (!t) {
        t = { id: travellerService.create({
          customer_id: c.id, full_name: c.full_name, relationship: 'Other', date_of_birth: c.date_of_birth, gender: c.gender,
          nationality: c.nationality, passport_number: c.passport_number, passport_issue_date: c.passport_issue_date,
          passport_expiry_date: c.passport_expiry_date
        }).id };
      }
      if (db.prepare('SELECT 1 FROM booking_travellers WHERE booking_id = ? AND traveller_id = ?').get(bookingId, t.id)) {
        throw new Error('This customer is already in the group.');
      }
      travellerService.addToBooking(bookingId, t.id, notes);
      return { success: true };
    })();
  },
  remove(membershipId, bookingId) {
    return travellerService.removeFromBooking(membershipId, bookingId);
  }
};

/** Groups a booking can be placed in, with seats left (Hajj groups with a limit), for the booking form. */
function groupOptions(type) {
  const db = getDb();
  if (type === 'Hajj') {
    return db.prepare('SELECT id, group_name, departure_date, total_seats, total_pilgrims FROM hajj_groups ORDER BY departure_date IS NULL, departure_date, id').all()
      .map((g) => ({ id: g.id, group_type: 'Hajj', label: `${g.group_name}${g.departure_date ? ` — ${g.departure_date}` : ''}`,
        seats_left: g.total_seats > 0 ? Math.max(g.total_seats - (g.total_pilgrims || 0), 0) : null }));
  }
  if (type === 'Umrah') {
    return db.prepare('SELECT id, group_name, departure_date, total_seats, total_passengers FROM umrah_groups ORDER BY departure_date IS NULL, departure_date, id').all()
      .map((g) => ({ id: g.id, group_type: 'Umrah', label: `${g.group_name}${g.departure_date ? ` — ${g.departure_date}` : ''}`,
        seats_left: g.total_seats > 0 ? Math.max(g.total_seats - (g.total_passengers || 0), 0) : null }));
  }
  if (type === 'Tour') {
    return db.prepare('SELECT id, tour_name, start_date,end_date,region,package_price,total_seats, available_seats FROM tours ORDER BY start_date IS NULL, start_date, id').all()
      .map((g) => ({ id: g.id, group_type: 'Tour', label: `${g.tour_name}${g.start_date ? ` — ${g.start_date}` : ''}`,
        seats_left: g.total_seats > 0 ? Math.max(g.available_seats || 0, 0) : null }));
  }
  return [];
}

/**
 * Booking pick-lists. With no arguments: the 200 newest (as before). With `search`: bookings whose code, customer name, phone,
 * CNIC or passport matches (so a booking is found by typing its code, however old it is). With `id`: just that booking (to show the
 * label of a saved choice). Extra fields let a picker show who and when without a second call.
 */
function listOptions({ search = '', id = null, customerId = null, withBalance = false, limit = 200 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};
  if (id) { conditions.push('b.id = @id'); params.id = id; }
  if (customerId) { conditions.push('b.customer_id = @customerId'); params.customerId = customerId; }
  if (withBalance) conditions.push("b.remaining_amount > 0 AND b.status <> 'Cancelled'"); // a cancelled booking owes nothing on its sale
  if (search && String(search).trim()) {
    conditions.push(`(b.booking_code LIKE @q OR c.full_name LIKE @q OR c.phone LIKE @q OR c.cnic LIKE @q OR c.passport_number LIKE @q
      OR EXISTS (SELECT 1 FROM booking_travellers bt JOIN travellers t ON t.id = bt.traveller_id WHERE bt.booking_id = b.id AND (t.full_name LIKE @q OR t.passport_number LIKE @q)))`);
    params.q = `%${String(search).trim()}%`;
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return withCancellationBalances(db,db
    .prepare(
      `SELECT b.id, b.booking_code, b.booking_type, b.departure_date, b.status, b.number_of_passengers, b.customer_id, c.full_name AS customer_name,
              b.total_price, b.paid_amount, b.remaining_amount
       FROM bookings b JOIN customers c ON c.id = b.customer_id
       ${where} ORDER BY b.created_at DESC, b.id DESC LIMIT @limit`
    )
    .all({ ...params, limit: Math.min(Math.max(Number(limit) || 200, 1), 500) })
    .map((r) => ({ ...r, label: `${r.booking_code} — ${r.customer_name}` })));
}

/**
 * Bookings with a departure or return date inside a window - Section 49,
 * "Upcoming Travel" - with a one-line status roll-up per service area so
 * staff can see at a glance what's still outstanding for each trip.
 */
function upcomingTravel({ from, to } = {}) {
  const db = getDb();
  const t = new Date();
  const today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;   // local date, not UTC
  const range = { from: from || today, to: to || '2999-12-31' };

  const rows = db
    .prepare(
      `SELECT b.*, c.full_name AS customer_name, c.phone AS customer_phone
       FROM bookings b JOIN customers c ON c.id = b.customer_id
       WHERE (b.departure_date BETWEEN @from AND @to) OR (b.return_date BETWEEN @from AND @to)
       ORDER BY b.departure_date ASC`
    )
    .all(range);

  const flightStatus = db.prepare("SELECT status FROM flights WHERE booking_id = ? ORDER BY id DESC LIMIT 1");
  const hotelExists = db.prepare("SELECT id FROM hotels WHERE booking_id = ? ORDER BY id DESC LIMIT 1");
  const visaStatus = db.prepare("SELECT status FROM visa_applications WHERE booking_id = ? ORDER BY id DESC LIMIT 1");
  const transportStatus = db.prepare("SELECT status FROM transportation WHERE booking_id = ? ORDER BY id DESC LIMIT 1");

  const readiness = require('./readinessService');
  return rows.map((b) => {
    const r = readiness.check(b.id);
    return {
    ...b,
    readiness: r.applicable ? { ready: r.ready, blockers: r.blockers, warnings: r.warnings, signed_off: !!b.ready_at } : null,
    flightStatus: flightStatus.get(b.id)?.status || 'Not booked',
    hotelStatus: hotelExists.get(b.id) ? 'Booked' : 'Not booked',
    visaStatus: visaStatus.get(b.id)?.status || 'Not started',
    transportStatus: transportStatus.get(b.id)?.status || 'Not booked'
    };
  });
}

module.exports = {
  BOOKING_TYPES,
  STATUSES,
  list,
  get,
  listByCustomer,
  create,
  update,
  remove,
  groupOptions,
  passengers,
  getReferenceOptions,
  packageOptions,
  listOptions,
  upcomingTravel
};
