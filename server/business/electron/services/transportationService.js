const { getDb } = require('../../src/database/db');
const { makeCrudService } = require('./genericCrud');
const { assertValidDate } = require('./validation');
const bookingMembers = require('./bookingMembers');

const STATUSES = ['Scheduled', 'In Progress', 'Completed', 'Cancelled'];

const FIELDS = [
  'booking_id', 'vehicle', 'vehicle_number', 'driver', 'driver_phone',
  'pickup_location', 'drop_location', 'pickup_date', 'pickup_time',
  'cost', 'selling_price', 'status', 'notes', 'supplier_id', 'package_component_id', 'transport_type'
];

function validate(payload) {
  if (!payload.pickup_location || !payload.pickup_location.trim()) {
    throw new Error('Pickup location is required.');
  }
  if (payload.status && !STATUSES.includes(payload.status)) {
    throw new Error('Please select a valid status.');
  }
  assertValidDate(payload.pickup_date, 'Pickup date');
}

const crud = makeCrudService('transportation', FIELDS, { validate, recordLabelField: 'pickup_location' });

const MEMBERS = { table: 'transportation_travellers', fk: 'transportation_id', ownerTable: 'transportation' };

/** Customer-first list (booking holder + passenger count), searchable by customer, passport, booking code; status + date filters. */
function list({ search = '', status = '', dateFrom = '', dateTo = '', bookingId = null, page = 1, pageSize = 20 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};
  if (search && search.trim()) {
    conditions.push(`(x.pickup_location LIKE @q OR x.drop_location LIKE @q OR x.driver LIKE @q OR x.vehicle LIKE @q OR x.vehicle_number LIKE @q
      OR c.full_name LIKE @q OR c.passport_number LIKE @q OR b.booking_code LIKE @q
      OR EXISTS (SELECT 1 FROM booking_travellers bt JOIN travellers t ON t.id = bt.traveller_id WHERE bt.booking_id = x.booking_id AND (t.full_name LIKE @q OR t.passport_number LIKE @q)))`);
    params.q = `%${search.trim()}%`;
  }
  if (status) { conditions.push('x.status = @status'); params.status = status; }
  if (dateFrom) { conditions.push('x.pickup_date >= @dateFrom'); params.dateFrom = String(dateFrom).slice(0, 10); }
  if (dateTo) { conditions.push('x.pickup_date <= @dateTo'); params.dateTo = String(dateTo).slice(0, 10); }
  if (bookingId) { conditions.push('x.booking_id = @bookingId'); params.bookingId = bookingId; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const from = `FROM transportation x LEFT JOIN bookings b ON b.id = x.booking_id LEFT JOIN customers c ON c.id = b.customer_id LEFT JOIN suppliers s ON s.id = x.supplier_id`;

  const total = db.prepare(`SELECT COUNT(*) AS c ${from} ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(`SELECT x.*, b.booking_code, b.number_of_passengers, c.id AS customer_id, c.full_name AS customer_name, s.name AS supplier_name
              ${from} ${where} ORDER BY x.created_at DESC, x.id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

function listByBooking(bookingId) {
  const db = getDb();
  return db.prepare('SELECT * FROM transportation WHERE booking_id = ? ORDER BY pickup_date').all(bookingId);
}

/** Who is in this vehicle: the booking's lead + travellers, ticked or not (nothing saved yet = everybody). */
function listMembers(transportId) { return bookingMembers.listMembers(getDb(), MEMBERS, transportId); }
function saveMembers(transportId, members) { return bookingMembers.saveMembers(getDb(), MEMBERS, transportId, members); }

module.exports = { ...crud, list, listByBooking, members: { list: listMembers, save: saveMembers }, STATUSES };
