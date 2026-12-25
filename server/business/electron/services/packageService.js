const { getDb } = require('../../src/database/db');
const currencyService = require('./currencyService');

const PACKAGE_TYPES = ['Umrah', 'Hajj', 'Tour', 'Custom'];
const STATUSES = ['Active', 'Inactive'];

// Component types allowed per package type, matching the service list each
// product line can contain. 'Custom' packages may use anything from any list.
const COMPONENT_TYPES_BY_TYPE = {
  Umrah: [
    'Flight', 'Visa', 'Makkah Hotel', 'Madinah Hotel', 'Other Hotels',
    'Airport Pickup / Drop', 'Intercity Transport', 'Ziyarat', 'Food',
    'Insurance', 'Other Services'
  ],
  Hajj: [
    'Flight', 'Visa', 'Hotel', 'Transport', 'Hajj Services', 'Ziyarat',
    'Food', 'Insurance', 'Other Services'
  ],
  Tour: [
    'Flight', 'Hotel', 'Airport Transfers', 'Local Transport',
    'Tours / Activities', 'Sightseeing', 'Guide Services', 'Meals',
    'Insurance', 'Other Services'
  ]
};
COMPONENT_TYPES_BY_TYPE.Custom = Array.from(
  new Set(Object.values(COMPONENT_TYPES_BY_TYPE).flat())
);

// Where an auto-created booking-level service for a component ends up.
// `serviceType` is only used for the other_services table, whose
// service_type column is itself a constrained enum (see otherServiceService).
const COMPONENT_TYPE_GROUPS = {
  Flight: { table: 'flights' },
  Visa: { table: 'visa_applications' },
  'Makkah Hotel': { table: 'hotels' },
  'Madinah Hotel': { table: 'hotels' },
  'Other Hotels': { table: 'hotels' },
  Hotel: { table: 'hotels' },
  Hotels: { table: 'hotels' },
  'Airport Pickup / Drop': { table: 'transportation' },
  'Intercity Transport': { table: 'transportation' },
  Transport: { table: 'transportation' },
  'Airport Transfers': { table: 'transportation' },
  'Local Transport': { table: 'transportation' },
  Ziyarat: { table: 'other_services', serviceType: 'Ziyarat' },
  Food: { table: 'other_services', serviceType: 'Food' },
  Meals: { table: 'other_services', serviceType: 'Meals' },
  Insurance: { table: 'other_services', serviceType: 'Insurance' },
  'Hajj Services': { table: 'other_services', serviceType: 'Hajj Services' },
  'Guide Services': { table: 'other_services', serviceType: 'Guide' },
  Sightseeing: { table: 'other_services', serviceType: 'Sightseeing' },
  'Tours / Activities': { table: 'other_services', serviceType: 'Tours' },
  'Other Services': { table: 'other_services', serviceType: 'Miscellaneous' }
};

const extraTypes={
 flights:['Domestic Flight','International Flight','Air Ticket'],
 hotels:['Accommodation'],
 transportation:['Bus','Coaster','Private Car','Airport Transfer','Local Transportation'],
 other_services:['Train Tickets','Breakfast','Lunch','Dinner','Tour Guide','Activities','Entry Tickets','Jeep Safari','Travel Insurance','Umrah Services','Custom Service']
};
for(const [table,types] of Object.entries(extraTypes))for(const name of types){
 const serviceType=/Breakfast|Lunch|Dinner/.test(name)?'Meals':name.includes('Tickets')?'Tickets':name==='Tour Guide'?'Guide':name==='Travel Insurance'?'Insurance':/Activities|Safari/.test(name)?'Excursions':'Miscellaneous';
 COMPONENT_TYPE_GROUPS[name]={table,serviceType};
}
for(const type of PACKAGE_TYPES)COMPONENT_TYPES_BY_TYPE[type]=[...new Set([...COMPONENT_TYPES_BY_TYPE[type],...Object.keys(COMPONENT_TYPE_GROUPS).filter(x=>!['Umrah Services','Hajj Services'].includes(x)||x.startsWith(type)||type==='Custom')])];
function offer(p){
 if(!p.fares?.plan)return p;
 return {...p,components:withComponents(getDb(),p).components.map(({component_type,selling_price,nights})=>({component_type,selling_price,nights}))};
}
function validate(payload) {
  if (!payload.package_name || !payload.package_name.trim()) throw new Error('Package name is required.');
  for(const amount of [payload.selling_price,payload.supplier_cost,...(payload.components||[]).flatMap(x=>[x.cost,x.selling_price])]){
    if(amount!=null && (!Number.isFinite(Number(amount)) || Number(amount)<0))throw Error('Package prices and costs must be non-negative numbers.');
  }
  const packageType = payload.package_type || 'Custom';
  if (!PACKAGE_TYPES.includes(packageType)) throw new Error('Please select a valid package type.');
  if (payload.departure_date && payload.return_date && new Date(payload.return_date) < new Date(payload.departure_date)) {
    throw new Error('Return date cannot be before the departure date.');
  }
  const allowed = COMPONENT_TYPES_BY_TYPE[packageType] || COMPONENT_TYPES_BY_TYPE.Custom;
  for (const comp of payload.components || []) {
    if (COMPONENT_TYPE_GROUPS[comp.component_type]?.table === 'hotels' && payload.departure_date && payload.return_date) {
      const days=(Date.parse(payload.return_date)-Date.parse(payload.departure_date))/86400000;
      if (nightsOf(comp)>days) throw Error('Hotel nights exceed package dates. Check Nights and Cost.');
    }
    if (comp.component_type && !allowed.includes(comp.component_type)) {
      throw new Error(`"${comp.component_type}" is not a valid component for a ${packageType} package.`);
    }
  }
}

// ---------------------------------------------------------------------------
// Legacy mirror: the Umrah/Hajj pages' Groups & Pilgrims features predate the
// central Package Management module and still store group.package_id against
// the old umrah_packages/hajj_packages tables. Rather than change those
// foreign keys, every Umrah/Hajj package edited here is mirrored into the
// matching legacy table so it keeps showing up in the Groups dropdown -
// package editing itself always happens on the central row.
// ---------------------------------------------------------------------------

// Hotel nights typed on a component: blank = not set; otherwise a whole number of nights, 0 or more.
function nightsOf(comp) {
  if (comp.nights === '' || comp.nights === null || comp.nights === undefined) return null;
  const n = Number(comp.nights);
  if (!Number.isInteger(n) || n < 0) throw new Error('Nights must be a whole number, 0 or more.');
  return n;
}

function legacyUmrahFieldsFrom(pkg) {
  const has = (types) => pkg.components.some((c) => types.includes(c.component_type));
  const find = (types) => pkg.components.find((c) => types.includes(c.component_type));
  const transport = find(['Intercity Transport', 'Airport Pickup / Drop']);
  return {
    package_name: pkg.package_name,
    departure_date: pkg.departure_date || null,
    return_date: pkg.return_date || null,
    number_of_days: pkg.number_of_days || null,
    visa_included: has(['Visa']) ? 1 : 0,
    flight_included: has(['Flight']) ? 1 : 0,
    hotel_included: has(['Makkah Hotel', 'Madinah Hotel', 'Other Hotels']) ? 1 : 0,
    transport_included: has(['Intercity Transport', 'Airport Pickup / Drop']) ? 1 : 0,
    food_included: has(['Food']) ? 1 : 0,
    ziyarat_included: has(['Ziyarat']) ? 1 : 0,
    makkah_hotel: find(['Makkah Hotel'])?.description || null,
    madinah_hotel: find(['Madinah Hotel'])?.description || null,
    makkah_nights: find(['Makkah Hotel'])?.nights ?? null,
    madinah_nights: find(['Madinah Hotel'])?.nights ?? null,
    transport_details: transport?.description || null,
    package_cost: pkg.estimated_cost,
    selling_price: pkg.selling_price,
    description: pkg.description || null
  };
}

function legacyHajjFieldsFrom(pkg) {
  const hotels = pkg.components.filter((c) => c.component_type === 'Hotel');
  return {
    package_name: pkg.package_name,
    departure_date: pkg.departure_date || null,
    return_date: pkg.return_date || null,
    makkah_hotel: hotels[0]?.description || null,
    madinah_hotel: hotels[1]?.description || null,
    package_cost: pkg.estimated_cost,
    selling_price: pkg.selling_price,
    description: pkg.description || null
  };
}

// Creates or updates the legacy mirror row for a just-saved Umrah/Hajj
// central package, and stamps legacy_mirror_table/legacy_mirror_id back onto
// the central row if this is the first time it gets one (e.g. it was
// switched from Custom to Umrah, or predates this feature).
function syncLegacyMirror(db, packageId) {
  let pkg = withComponents(db, db.prepare('SELECT * FROM packages WHERE id = ?').get(packageId));
  // Type switched (Umrah -> Hajj, or to Tour/Custom): the old mirror would otherwise stay behind as a ghost package in the
  // other product's Groups dropdown. It is removed when no Group uses it; if one does, it stays (that Group keeps working).
  const wantedTable = pkg.package_type === 'Umrah' ? 'umrah_packages' : pkg.package_type === 'Hajj' ? 'hajj_packages' : null;
  if (pkg.legacy_mirror_table && pkg.legacy_mirror_table !== wantedTable) {
    if (removeLegacyMirrorIfUnused(db, pkg)) {
      db.prepare('UPDATE packages SET legacy_mirror_table = NULL, legacy_mirror_id = NULL WHERE id = ?').run(packageId);
      pkg = { ...pkg, legacy_mirror_table: null, legacy_mirror_id: null };
    }
  }
  if (pkg.package_type === 'Umrah') {
    const fields = legacyUmrahFieldsFrom(pkg);
    if (pkg.legacy_mirror_table === 'umrah_packages' && pkg.legacy_mirror_id) {
      db.prepare(
        `UPDATE umrah_packages SET package_name=@package_name, departure_date=@departure_date, return_date=@return_date,
          number_of_days=@number_of_days, visa_included=@visa_included, flight_included=@flight_included,
          hotel_included=@hotel_included, transport_included=@transport_included, food_included=@food_included,
          ziyarat_included=@ziyarat_included, makkah_hotel=@makkah_hotel, madinah_hotel=@madinah_hotel,
          makkah_nights=@makkah_nights, madinah_nights=@madinah_nights, transport_details=@transport_details, package_cost=@package_cost, selling_price=@selling_price,
          description=@description WHERE id=@id`
      ).run({ ...fields, id: pkg.legacy_mirror_id });
    } else {
      const mirrorId = db
        .prepare(
          `INSERT INTO umrah_packages (
            package_name, package_type, departure_date, return_date, number_of_days,
            visa_included, flight_included, hotel_included, transport_included, food_included, ziyarat_included,
            makkah_hotel, madinah_hotel, makkah_nights, madinah_nights, transport_details, package_cost, selling_price, description
          ) VALUES (@package_name, 'Custom', @departure_date, @return_date, @number_of_days,
            @visa_included, @flight_included, @hotel_included, @transport_included, @food_included, @ziyarat_included,
            @makkah_hotel, @madinah_hotel, @makkah_nights, @madinah_nights, @transport_details, @package_cost, @selling_price, @description)`
        )
        .run(fields).lastInsertRowid;
      db.prepare('UPDATE packages SET legacy_mirror_table = ?, legacy_mirror_id = ? WHERE id = ?').run('umrah_packages', mirrorId, packageId);
    }
  } else if (pkg.package_type === 'Hajj') {
    const fields = legacyHajjFieldsFrom(pkg);
    if (pkg.legacy_mirror_table === 'hajj_packages' && pkg.legacy_mirror_id) {
      db.prepare(
        `UPDATE hajj_packages SET package_name=@package_name, departure_date=@departure_date, return_date=@return_date,
          makkah_hotel=@makkah_hotel, madinah_hotel=@madinah_hotel, package_cost=@package_cost,
          selling_price=@selling_price, description=@description WHERE id=@id`
      ).run({ ...fields, id: pkg.legacy_mirror_id });
    } else {
      const mirrorId = db
        .prepare(
          `INSERT INTO hajj_packages (package_name, departure_date, return_date, makkah_hotel, madinah_hotel, package_cost, selling_price, description)
           VALUES (@package_name, @departure_date, @return_date, @makkah_hotel, @madinah_hotel, @package_cost, @selling_price, @description)`
        )
        .run(fields).lastInsertRowid;
      db.prepare('UPDATE packages SET legacy_mirror_table = ?, legacy_mirror_id = ? WHERE id = ?').run('hajj_packages', mirrorId, packageId);
    }
  }
}

// Best-effort cleanup: only removes the mirror row if nothing (a Group)
// still points at it - if it does, the mirror is left in place (orphaned
// from this central package, but the Group keeps working) rather than
// risk a foreign-key error or a broken Group.
function removeLegacyMirrorIfUnused(db, pkg) {
  if (!pkg.legacy_mirror_table || !pkg.legacy_mirror_id) return false;
  // Only ever touch the two known mirror tables; a savepoint keeps a refused delete (a Group still uses it) from
  // poisoning the surrounding transaction.
  if (!['umrah_packages', 'hajj_packages'].includes(pkg.legacy_mirror_table)) return false;
  db.exec('SAVEPOINT drop_mirror');
  try {
    db.prepare(`DELETE FROM ${pkg.legacy_mirror_table} WHERE id = ?`).run(pkg.legacy_mirror_id);
    db.exec('RELEASE drop_mirror');
    return true;
  } catch {
    // Referenced by an existing Group - leave the mirror row in place.
    db.exec('ROLLBACK TO drop_mirror');
    db.exec('RELEASE drop_mirror');
    return false;
  }
}

function withComponents(db, pkg) {
  const components = db
    .prepare(
      `SELECT pc.*, s.name AS supplier_name
       FROM package_components pc LEFT JOIN suppliers s ON s.id = pc.supplier_id
       WHERE pc.package_id = ? ORDER BY pc.id`
    )
    .all(pkg.id);
  const estimatedCost = components.length ? components.reduce((sum,c)=>require('./money').add(sum,c.cost),0) : Number(pkg.supplier_cost||0);
  return {
    ...pkg,
    components,
    package_price: pkg.selling_price,
    estimated_cost: estimatedCost,
    estimated_profit: require('./money').sub(pkg.selling_price,estimatedCost)
  };
}

function list({ search = '', packageType = 'All', status = 'All', page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};
  if (search && search.trim()) {
    conditions.push('(package_name LIKE @q OR destination LIKE @q)');
    params.q = `%${search.trim()}%`;
  }
  if (packageType && packageType !== 'All') { conditions.push('package_type = @packageType'); params.packageType = packageType; }
  if (status && status !== 'All') { conditions.push('status = @status'); params.status = status; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const total = db.prepare(`SELECT COUNT(*) AS c FROM packages ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM package_components pc WHERE pc.package_id = p.id) AS component_count
       FROM packages p ${where} ORDER BY p.created_at DESC, p.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  return { rows: rows.map((r) => ({ ...r, package_price: r.selling_price })), total, page, pageSize };
}

function get(id) {
  const db = getDb();
  const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(id);
  if (!pkg) throw new Error('Package not found.');
  return withComponents(db, pkg);
}

// Cost visibility is determined by the server session. Match existing rows by ID
// so an edit to a description or selling price never replaces a hidden cost with zero.
function retainCosts(payload, existing = {}) {
  const costs = new Map((existing.components || []).map(row => [Number(row.id), row.cost]));
  const components = payload.components?.map(row => {
    const id = Number(row.id);
    if (row.id != null && !costs.has(id)) throw Error('Package components changed. Reopen the package.');
    const cost = costs.get(id) ?? 0;
    costs.delete(id);
    return { ...row, cost };
  });
  return { ...payload, components, supplier_cost:existing.supplier_cost ?? 0, markup:existing.markup ?? 0 };
}

function create(payload, hideCosts = false) {
  if (hideCosts) payload = retainCosts(payload);
  validate(payload);
  const db = getDb();

  const tx = db.transaction(() => {
    const result = db
      .prepare(
        `INSERT INTO packages (
          package_name, package_type, destination, duration, departure_date, return_date, number_of_days,
          description, supplier_cost, selling_price, markup, currency, status
        ) VALUES (
          @package_name, @package_type, @destination, @duration, @departure_date, @return_date, @number_of_days,
          @description, @supplier_cost, @selling_price, @markup, @currency, @status
        )`
      )
      .run({
        package_name: payload.package_name.trim(),
        package_type: payload.package_type || 'Custom',
        destination: payload.destination || null,
        duration: payload.duration || null,
        departure_date: payload.departure_date || null,
        return_date: payload.return_date || null,
        number_of_days: payload.number_of_days || null,
        description: payload.description || null,
        supplier_cost: Number(payload.supplier_cost || 0),
        selling_price: Number(payload.selling_price || 0),
        markup: Number(payload.markup || 0),
        currency: currencyService.getCurrency(),
        status: payload.status || 'Active'
      });
    const packageId = result.lastInsertRowid;

    for (const comp of payload.components || []) {
      if (!comp.component_type) continue;
      db.prepare(
        `INSERT INTO package_components (package_id, component_type, description, cost, selling_price, supplier_id, nights)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        packageId,
        comp.component_type,
        comp.description || null,
        Number(comp.cost || 0),
        Number(comp.selling_price || 0),
        comp.supplier_id || null,
        nightsOf(comp)
      );
    }

    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Package Created', 'package', ?, ?)`
    ).run(packageId, `${payload.package_type || 'Custom'} package "${payload.package_name}" created`);

    if (payload.package_type === 'Umrah' || payload.package_type === 'Hajj') {
      syncLegacyMirror(db, packageId);
    }

    require('./departureRates').save(db,packageId,payload,hideCosts);
    return packageId;
  });

  return { id: tx() };
}

function update(id, payload, hideCosts = false) {
  validate(payload);
  const db = getDb();
  const existing = db.prepare('SELECT id FROM packages WHERE id = ?').get(id);
  if (!existing) throw new Error('Package not found.');

  const tx = db.transaction(() => {
    db.prepare('SELECT id FROM packages WHERE id=? FOR UPDATE').get(id);
    if(!db.prepare('SELECT id FROM package_versions WHERE package_id=? LIMIT 1').get(id))require('./departureRates').version(db,id);
    if (hideCosts) {
      db.prepare('SELECT id FROM packages WHERE id = ? FOR UPDATE').get(id);
      payload = retainCosts(payload, get(id));
    }
    db.prepare(
      `UPDATE packages SET package_name=@package_name, package_type=@package_type, destination=@destination, duration=@duration,
        departure_date=@departure_date, return_date=@return_date, number_of_days=@number_of_days, description=@description,
        supplier_cost=@supplier_cost, selling_price=@selling_price, markup=@markup, currency=@currency, status=@status,
        updated_at=datetime('now') WHERE id=@id`
    ).run({
      id,
      package_name: payload.package_name.trim(),
      package_type: payload.package_type || 'Custom',
      destination: payload.destination || null,
      duration: payload.duration || null,
      departure_date: payload.departure_date || null,
      return_date: payload.return_date || null,
      number_of_days: payload.number_of_days || null,
      description: payload.description || null,
      supplier_cost: Number(payload.supplier_cost || 0),
      selling_price: Number(payload.selling_price || 0),
      markup: Number(payload.markup || 0),
      currency: currencyService.getCurrency(),
      status: payload.status || 'Active'
    });

    if (Array.isArray(payload.components)) {
      db.prepare('DELETE FROM package_components WHERE package_id = ?').run(id);
      for (const comp of payload.components) {
        if (!comp.component_type) continue;
        db.prepare(
          `INSERT INTO package_components (package_id, component_type, description, cost, selling_price, supplier_id, nights)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(
          id,
          comp.component_type,
          comp.description || null,
          Number(comp.cost || 0),
          Number(comp.selling_price || 0),
          comp.supplier_id || null,
          nightsOf(comp)
        );
      }
    }

    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Package Updated', 'package', ?, ?)`
    ).run(id, `Package #${id} updated`);

    // Always: also retires a stale mirror when an Umrah/Hajj package is switched to Tour/Custom.
    syncLegacyMirror(db, id);
    require('./departureRates').save(db,id,payload,hideCosts);
  });
  tx();

  return { success: true };
}

// Historical bookings keep their own frozen snapshot (see bookingService),
// so a package can always be edited or archived freely without touching
// anything already sold - deleting it only removes it as a future option.
function remove(id) {
  const db = getDb();
  const pkg = db.prepare('SELECT * FROM packages WHERE id = ?').get(id);
  if (!pkg) throw new Error('Package not found.');
  const bookingCount = db.prepare('SELECT COUNT(*) AS c FROM bookings WHERE package_id = ?').get(id).c;
  if (bookingCount > 0) {
    throw new Error('This package has bookings linked to it. Set it to Inactive instead of deleting it.');
  }
  return db.transaction(() => {
    db.prepare('DELETE FROM packages WHERE id = ?').run(id);
    removeLegacyMirrorIfUnused(db, pkg);
    db.prepare(
      `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Record Deleted', 'package', ?, ?)`
    ).run(id, `Package "${pkg.package_name}" deleted`);
    return { success: true };
  })();
}

function options() {
  const db = getDb();
  return db.prepare("SELECT id, package_name, package_type, destination, selling_price, sale_basis, cost_basis, fares, currency FROM packages WHERE status = 'Active' ORDER BY package_name").all().map(offer);
}

// Used by the "Create Booking" flow's Select Package step, once a booking
// type (Umrah/Hajj/Tour/Custom) has been chosen.
function optionsByType(packageType) {
  const db = getDb();
  if (!packageType || !PACKAGE_TYPES.includes(packageType)) return options();
  return db
    .prepare(
      "SELECT id, package_name, package_type, destination, duration, departure_date, return_date, selling_price, sale_basis, cost_basis, fares, currency FROM packages WHERE status = 'Active' AND package_type = ? ORDER BY package_name"
    )
    .all(packageType).map(offer);
}

// Full package + components, used by bookingService to build a booking's
// frozen snapshot and to auto-create the linked flights/visa/hotel/etc rows.
function getForBooking(id) {
  const pkg=get(id);
  if(pkg.status!=='Active')throw Error('Select an active package for a new booking.');
  return pkg;
}

module.exports = {
  PACKAGE_TYPES,
  STATUSES,
  COMPONENT_TYPES_BY_TYPE,
  COMPONENT_TYPE_GROUPS,
  // Backwards-compatible alias: the original generic package builder only
  // ever offered one flat list of component types.
  COMPONENT_TYPES: COMPONENT_TYPES_BY_TYPE.Custom,
  list,
  get,
  create,
  update,
  remove,
  options,
  optionsByType,
  getForBooking
};
