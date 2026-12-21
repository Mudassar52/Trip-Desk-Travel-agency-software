const { getDb } = require('../../src/database/db');
const { makeCrudService } = require('./genericCrud');
const { assertValidDate } = require('./validation');
const { isLeadDuplicate } = require('./bookingMembers');

const FIELDS = [
  'booking_id', 'hotel_name', 'country', 'city', 'address', 'contact',
  'check_in', 'check_out', 'room_type', 'number_of_rooms', 'number_of_nights',
  'booking_reference', 'cost', 'selling_price', 'notes', 'supplier_id', 'package_component_id',
  'location_type', 'room_number', 'bed_type', 'meal_plan', 'number_of_guests', 'confirmation_number', 'status', 'hotel_master_id'
];

const STATUSES = ['Confirmed', 'Pending', 'Checked In', 'Cancelled', 'Completed'];

function nightsBetween(checkIn, checkOut) {
  if (!checkIn || !checkOut) return null;
  const a = Date.parse(`${String(checkIn).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(checkOut).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return null;
  return Math.round((b - a) / 86400000);
}

function validate(payload) {
  if(payload.status&&!STATUSES.includes(payload.status))throw Error('Invalid hotel status.');
  if (!payload.hotel_name || !payload.hotel_name.trim()) {
    throw new Error('Hotel name is required.');
  }
  if (payload.hotel_master_id && !getDb().prepare('SELECT 1 FROM hotel_master WHERE id = ?').get(payload.hotel_master_id)) {
    throw new Error('The selected hotel is not in the Hotel Master.');
  }
  assertValidDate(payload.check_in, 'Check-in date');
  assertValidDate(payload.check_out, 'Check-out date');
  if (payload.check_in && payload.check_out && new Date(payload.check_out) < new Date(payload.check_in)) {
    throw new Error('Check-out date cannot be before check-in date.');
  }
}

/** Nights always follow the dates (nobody types them): check-out minus check-in. Without both dates the typed value is kept. */
function withNights(payload, existing) {
  const p = { ...payload };
  const ci = p.check_in !== undefined ? p.check_in : existing && existing.check_in;
  const co = p.check_out !== undefined ? p.check_out : existing && existing.check_out;
  const n = nightsBetween(ci, co);
  if (n !== null && (p.check_in !== undefined || p.check_out !== undefined || p.number_of_nights !== undefined)) p.number_of_nights = n;
  return p;
}

const crud = makeCrudService('hotels', FIELDS, { validate, recordLabelField: 'hotel_name' });

function create(payload) {
  if(['Checked In','Completed'].includes(payload.status))throw Error('Use Check in and Check out to record the stay.');
  const r = crud.create(withNights(payload));
  return { ...r, warnings: require('./hotelMasterService').warningsForRow(r.id) }; // over-allotment is a warning, never a block
}
function update(id, payload) {
  return getDb().transaction(()=>{
  const existing = getDb().prepare('SELECT * FROM hotels WHERE id = ? FOR UPDATE').get(id);
  if(!existing)throw Error('Stay not found.');
  if(payload.status!==undefined && payload.status!==existing.status && (existing.arrived_at || payload.status==='Checked In' || payload.status==='Completed'))throw Error('Use the stay controls to check in or check out.');
  if(existing.arrived_at && payload.booking_id!==undefined && Number(payload.booking_id)!==Number(existing.booking_id))throw Error('A stay cannot be moved after check-in.');
  validate({...existing,...payload});
  const r = crud.update(id, withNights(payload, existing));
  return { ...(r && typeof r === 'object' ? r : { success: true }), warnings: require('./hotelMasterService').warningsForRow(id) };
  })();
}

/** Customer-first list (booking holder + passenger count), searchable by customer, passport, booking code; status + date filters. */
function list({ search = '', status = '', dateFrom = '', dateTo = '', bookingId = null, page = 1, pageSize = 20 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};
  if (search && search.trim()) {
    conditions.push(`(h.hotel_name LIKE @q OR h.city LIKE @q OR h.country LIKE @q OR h.confirmation_number LIKE @q OR c.full_name LIKE @q OR c.passport_number LIKE @q OR b.booking_code LIKE @q
      OR EXISTS (SELECT 1 FROM booking_travellers bt JOIN travellers t ON t.id = bt.traveller_id WHERE bt.booking_id = h.booking_id AND (t.full_name LIKE @q OR t.passport_number LIKE @q)))`);
    params.q = `%${search.trim()}%`;
  }
  if (status) { conditions.push('h.status = @status'); params.status = status; }
  if (dateFrom) { conditions.push('h.check_in >= @dateFrom'); params.dateFrom = String(dateFrom).slice(0, 10); }
  if (dateTo) { conditions.push('h.check_in <= @dateTo'); params.dateTo = String(dateTo).slice(0, 10); }
  if (bookingId) { conditions.push('h.booking_id = @bookingId'); params.bookingId = bookingId; }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const from = `FROM hotels h LEFT JOIN bookings b ON b.id = h.booking_id LEFT JOIN customers c ON c.id = b.customer_id LEFT JOIN suppliers s ON s.id = h.supplier_id`;

  const total = db.prepare(`SELECT COUNT(*) AS c ${from} ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(`SELECT h.*, b.booking_code, b.number_of_passengers, c.id AS customer_id, c.full_name AS customer_name, s.name AS supplier_name
              ${from} ${where} ORDER BY h.created_at DESC, h.id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

function listByBooking(bookingId) {
  const db = getDb();
  return db.prepare('SELECT * FROM hotels WHERE booking_id = ? ORDER BY check_in').all(bookingId);
}

/**
 * Everyone who could stay in this hotel (the booking's lead customer + its travellers), each flagged with whether they are
 * on this stay and which room they are in.
 */
function listGuests(hotelId) {
  const db = getDb();
  const hotel = db.prepare('SELECT id, booking_id FROM hotels WHERE id = ?').get(hotelId);
  if (!hotel) throw new Error('Hotel record not found.');
  if (!hotel.booking_id) return { linked: false, guests: [] };
  const lead = db.prepare('SELECT c.id, c.full_name, c.gender, c.nationality, c.passport_number, c.passport_expiry_date FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?').get(hotel.booking_id);
  const saved = db.prepare('SELECT * FROM hotel_guests WHERE hotel_id = ?').all(hotelId);
  const hasSaved = saved.length > 0;
  const guests = [];
  const leadRow = saved.find((g) => g.is_lead);
  guests.push({ is_lead: 1, traveller_id: null, gender: lead.gender || '', nationality: lead.nationality || '', passport_number: lead.passport_number || '', passport_expiry_date: lead.passport_expiry_date || '', name: lead.full_name, relationship: 'Lead (booking holder)', selected: hasSaved ? !!leadRow : true, room_number: leadRow ? leadRow.room_number || '' : '' });
  const travellers = db.prepare(
    `SELECT t.id, t.full_name, t.relationship, t.gender, t.nationality, t.passport_number, t.passport_expiry_date FROM booking_travellers bt JOIN travellers t ON t.id = bt.traveller_id
     WHERE bt.booking_id = ? ORDER BY bt.id`
  ).all(hotel.booking_id).filter((t) => !isLeadDuplicate(lead, t));
  for (const t of travellers) {
    const row = saved.find((g) => g.traveller_id === t.id);
    guests.push({ is_lead: 0, traveller_id: t.id, gender: t.gender || '', nationality: t.nationality || '', passport_number: t.passport_number || '', passport_expiry_date: t.passport_expiry_date || '', name: t.full_name, relationship: t.relationship || 'Traveller', selected: hasSaved ? !!row : true, room_number: row ? row.room_number || '' : '' });
  }
  return { linked: true, guests };
}

/** Replace the hotel's guest list. `guests` = [{ is_lead, traveller_id, selected, room_number }]. */
function saveGuests(hotelId, guests) {
  const db = getDb();
  const hotel = db.prepare('SELECT id, booking_id FROM hotels WHERE id = ?').get(hotelId);
  if (!hotel) throw new Error('Hotel record not found.');
  if (!hotel.booking_id) throw new Error('Link this hotel to a booking first.');
  const onBooking = new Set(db.prepare('SELECT traveller_id FROM booking_travellers WHERE booking_id = ?').all(hotel.booking_id).map((r) => r.traveller_id));
  db.transaction(() => {
    db.prepare('DELETE FROM hotel_guests WHERE hotel_id = ?').run(hotelId);
    const ins = db.prepare('INSERT INTO hotel_guests (hotel_id, traveller_id, is_lead, room_number) VALUES (?, ?, ?, ?)');
    for (const g of guests || []) {
      if (!g.selected) continue;
      if (!g.is_lead && !onBooking.has(g.traveller_id)) throw new Error('A guest is not a traveller of this booking.');
      ins.run(hotelId, g.is_lead ? null : g.traveller_id, g.is_lead ? 1 : 0, (g.room_number || '').trim() || null);
    }
  })();
  return { success: true };
}

module.exports = { ...crud, create, update, STATUSES, nightsBetween, list, listByBooking, guests: { list: listGuests, save: saveGuests } };
