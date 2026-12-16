const { getDb } = require('../../src/database/db');
const currencyService = require('./currencyService');
const { assertValidDate } = require('./validation');
const bookingMembers = require('./bookingMembers');

const SERVICE_TYPES = [
  'Ziyarat', 'Food', 'Meals', 'Insurance', 'Tours', 'Excursions', 'Guide',
  'Sightseeing', 'Hajj Services', 'Tickets', 'Miscellaneous'
];
const STATUSES = ['Pending', 'Confirmed', 'Completed', 'Cancelled'];

const FIELDS = [
  'service_type', 'booking_id', 'customer_id', 'traveller_id', 'supplier_id',
  'description', 'service_date', 'cost', 'selling_price', 'currency', 'status', 'notes',
  'package_component_id'
];

function normalize(payload) {
  payload = { ...payload };
  for (const field of FIELDS) {
    if ((field.endsWith('_id') || field === 'service_date') && payload[field] === '') payload[field] = null;
  }
  return payload;
}

function validate(payload) {
  if (!payload.service_type || !SERVICE_TYPES.includes(payload.service_type)) {
    throw new Error('A valid service type is required.');
  }
  assertValidDate(payload.service_date, 'Service date');
}

const MEMBERS = { table: 'other_service_travellers', fk: 'other_service_id', ownerTable: 'other_services', legacyTravellerColumn: 'traveller_id' };

function list({ search = '', serviceType = 'All', status = '', dateFrom = '', dateTo = '', bookingId = null, page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};

  if (search && search.trim()) {
    conditions.push(`(os.description LIKE @q OR c.full_name LIKE @q OR c.passport_number LIKE @q OR b.booking_code LIKE @q OR bc.full_name LIKE @q OR bc.passport_number LIKE @q
      OR t.full_name LIKE @q OR t.passport_number LIKE @q
      OR EXISTS (SELECT 1 FROM booking_travellers bt JOIN travellers tt ON tt.id = bt.traveller_id WHERE bt.booking_id = os.booking_id AND (tt.full_name LIKE @q OR tt.passport_number LIKE @q)))`);
    params.q = `%${search.trim()}%`;
  }
  if (serviceType && serviceType !== 'All') { conditions.push('os.service_type = @serviceType'); params.serviceType = serviceType; }
  if (status) { conditions.push('os.status = @status'); params.status = status; }
  if (dateFrom) { conditions.push('os.service_date >= @dateFrom'); params.dateFrom = String(dateFrom).slice(0, 10); }
  if (dateTo) { conditions.push('os.service_date <= @dateTo'); params.dateTo = String(dateTo).slice(0, 10); }
  if (bookingId) { conditions.push('os.booking_id = @bookingId'); params.bookingId = bookingId; }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const baseFrom = `FROM other_services os
    LEFT JOIN customers c ON c.id = os.customer_id
    LEFT JOIN bookings b ON b.id = os.booking_id
    LEFT JOIN customers bc ON bc.id = b.customer_id
    LEFT JOIN travellers t ON t.id = os.traveller_id
    LEFT JOIN suppliers s ON s.id = os.supplier_id`;

  const total = db.prepare(`SELECT COUNT(*) AS c ${baseFrom} ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  // customer_name stays the service's own customer (as before); holder_name is the booking holder, shown first on the page
  const rows = db
    .prepare(
      `SELECT os.*, c.full_name AS customer_name, b.booking_code, b.number_of_passengers, bc.id AS holder_id,
              COALESCE(bc.full_name, c.full_name) AS holder_name, s.name AS supplier_name
       ${baseFrom} ${where} ORDER BY os.created_at DESC, os.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

function get(id) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT os.*, c.full_name AS customer_name, b.booking_code, b.number_of_passengers, s.name AS supplier_name
       FROM other_services os
       LEFT JOIN customers c ON c.id = os.customer_id
       LEFT JOIN bookings b ON b.id = os.booking_id
       LEFT JOIN suppliers s ON s.id = os.supplier_id
       WHERE os.id = ?`
    )
    .get(id);
  if (!row) throw new Error('Service not found.');
  return row;
}

function create(payload) {
  payload = normalize(payload);
  validate(payload);
  const db = getDb();
  const params = {};
  for (const f of FIELDS) params[f] = payload[f] ?? null;
  params.cost = Number(payload.cost || 0);
  params.selling_price = Number(payload.selling_price || 0);
  params.currency = currencyService.getCurrency();
  if (!params.status) params.status = 'Pending';

  const result = db
    .prepare(`INSERT INTO other_services (${FIELDS.join(', ')}) VALUES (${FIELDS.map((f) => `@${f}`).join(', ')})`)
    .run(params);

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Other Service Created', 'other_service', ?, ?)`
  ).run(result.lastInsertRowid, `${payload.service_type} service added`);

  return { id: result.lastInsertRowid };
}

function update(id, payload) {
  payload = normalize(payload);
  validate(payload);
  const db = getDb();
  const existing = db.prepare('SELECT id FROM other_services WHERE id = ?').get(id);
  if (!existing) throw new Error('Service not found.');

  const params = { id };
  const sets = [];
  for (const f of FIELDS) {
    if (payload[f] !== undefined) {
      sets.push(`${f} = @${f}`);
      params[f] = ['cost', 'selling_price'].includes(f) ? Number(payload[f] || 0) : payload[f];
    }
  }
  if (!sets.length) return { success: true };
  db.prepare(`UPDATE other_services SET ${sets.join(', ')} WHERE id = @id`).run(params);

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Other Service Updated', 'other_service', ?, ?)`
  ).run(id, `${payload.service_type || `#${id}`} service updated`);

  return { success: true };
}

function remove(id) {
  const db = getDb();
  db.prepare('DELETE FROM other_services WHERE id = ?').run(id);
  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Record Deleted', 'other_service', ?, ?)`
  ).run(id, `Other service #${id} deleted`);
  return { success: true };
}

/** Who is on this service (ziyarat etc.): the booking's lead + travellers, ticked or not. The old single traveller_id stays and sets the default tick. */
function listMembers(serviceId) { return bookingMembers.listMembers(getDb(), MEMBERS, serviceId); }
function saveMembers(serviceId, members) { return bookingMembers.saveMembers(getDb(), MEMBERS, serviceId, members); }

module.exports = { SERVICE_TYPES, STATUSES, list, get, create, update, remove, members: { list: listMembers, save: saveMembers } };
