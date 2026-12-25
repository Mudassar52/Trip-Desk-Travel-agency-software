const bookingMembers = require('./bookingMembers');
const leadMerge = require('./leadMerge');
const { getDb } = require('../../src/database/db');
const currencyService = require('./currencyService');
const autoWork = require('./workflowAutomation');
const leadPipeline = require('./leadPipelineService');

// 'Converted' is set by the system when a quotation becomes a booking; the other five are chosen by staff.
const STATUSES = ['Draft', 'Sent', 'Accepted', 'Rejected', 'Expired', 'Converted'];
const TYPES = ['Umrah', 'Hajj', 'Tour', 'Flight', 'Hotel', 'Visa', 'Transport', 'Custom Package'];
const TRAVEL_CLASSES = ['Economy', 'Business', 'First Class'];
const CATEGORIES = ['Flight', 'Hotel', 'Visa', 'Transport', 'Package', 'Other'];
const SENT_VIA = ['WhatsApp', 'Email', 'Printed', 'Other'];
// Optional per-row facts that feed the printed quotation (Umrah hotels, flight legs, hotel rows, price type, package link).
const UMRAH_DETAIL_KEYS = [
  'makkah_hotel', 'madinah_hotel', 'room_type', 'makkah_nights', 'madinah_nights', 'visa_details', 'transport_type', 'ziyarat',
  'makkah_checkin', 'makkah_checkout', 'madinah_checkin', 'madinah_checkout', 'makkah_distance', 'madinah_distance',
  'rooms', 'meal_plan', 'transport_route',
  'pax_type', 'package_id',
  'flight_direction', 'airline', 'flight_number', 'route', 'dep_time', 'arr_time', 'baggage', 'stops',
  'city', 'check_in', 'check_out', 'distance'
];

// Quotation type -> booking type used when converting.
const BOOKING_TYPE_FOR = {
  Umrah: 'Umrah', Hajj: 'Hajj', Tour: 'Tour', Flight: 'Flight', Hotel: 'Hotel', Visa: 'Visa',
  Transport: 'Transportation', 'Custom Package': 'Custom'
};

// Quotation types whose form has a Flight Itinerary section (mirrors src/pages/quotationFlow.js).
const FLIGHT_TYPES = ['Umrah', 'Hajj', 'Tour', 'Flight', 'Custom Package'];

// Columns the form writes directly. Totals (subtotal, discount, selling_price, balance_due, cost,
// expected_profit) are NOT in this list - they are always computed here, never trusted from the screen.
const HEADER_FIELDS = [
  'customer_id', 'lead_id', 'booking_id', 'supplier_id', 'group_id', 'quotation_type', 'quotation_date', 'customer_phone',
  'departure_city', 'destination', 'travel_date_from', 'travel_date_to', 'total_nights',
  'adults', 'children', 'infants', 'travel_class', 'notes', 'agent_name',
  'currency', 'terms', 'valid_until', 'status', 'sent_via', 'sent_at', 'customer_response', 'internal_notes'
];
const NULLABLE_ID_FIELDS = ['customer_id', 'lead_id', 'booking_id', 'supplier_id', 'group_id'];
const PRICING_INPUTS = ['discount_type', 'discount_value', 'advance_required', 'tax'];

const pad = (n) => String(n).padStart(2, '0');
const localToday = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const localNow = () => { const d = new Date(); return `${localToday()}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const num = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const blankToNull = (v) => (v === '' || v === undefined ? null : v);
const nightsBetween = (from, to) => Math.round((new Date(to) - new Date(from)) / 86400000);

function nextQuotationNumber(db) {
  const last = db.prepare('SELECT quotation_number FROM quotations ORDER BY id DESC LIMIT 1').get();
  let nextNum = 1;
  if (last?.quotation_number) {
    const match = last.quotation_number.match(/(\d+)$/);
    if (match) nextNum = Number(match[1]) + 1;
  }
  return `QT-${String(nextNum).padStart(6, '0')}`;
}

/** The group departure to put the booking in: only for Umrah / Hajj, and only if that group still exists. */
function groupFor(db, quotation, bookingType) {
  if (!quotation.group_id || !['Umrah', 'Hajj', 'Tour'].includes(bookingType)) return {};
  const table = bookingType === 'Tour' ? 'tours' : bookingType === 'Hajj' ? 'hajj_groups' : 'umrah_groups';
  return db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(quotation.group_id) ? { group_type: bookingType, group_id: quotation.group_id } : {};
}

/** The agent (if any) recorded on the lead a quotation came from. */
function leadAgentId(db, leadId) {
  if (!leadId) return undefined;
  const row = db.prepare('SELECT agent_id FROM leads WHERE id = ?').get(leadId);
  return row && row.agent_id && db.prepare('SELECT id FROM agents WHERE id = ?').get(row.agent_id) ? row.agent_id : undefined;
}

/** A Sent quotation whose "valid until" date has passed becomes Expired. Cheap; runs before every read. */
function expireOverdue(db) {
  db.prepare(
    `UPDATE quotations SET status = 'Expired', updated_at = datetime('now')
     WHERE status = 'Sent' AND valid_until IS NOT NULL AND valid_until <> '' AND valid_until < ?`
  ).run(localToday());
  autoWork.onQuotationsExpired(db);
}

function normaliseItem(raw, index, opts, previousById) {
  const row = index + 1;
  const name = String(raw.name || '').trim();
  if (!name) throw new Error(`Service row ${row}: enter a service / package name.`);
  const quantity = raw.quantity === undefined || raw.quantity === '' ? 1 : num(raw.quantity);
  if (!(quantity > 0)) throw new Error(`Service row ${row}: quantity must be more than zero.`);
  const unitPrice = num(raw.unit_price);
  if (unitPrice < 0) throw new Error(`Service row ${row}: unit price cannot be negative.`);
  const gross = quantity * unitPrice;
  const discount = num(raw.discount);
  if (discount < 0) throw new Error(`Service row ${row}: discount cannot be negative.`);
  if (discount > gross + 0.0001) throw new Error(`Service row ${row}: discount cannot be more than the row amount.`);

  // Internal cost. A user without View Profit never sees it, so what the screen sends back is blank - keep what is stored.
  let costPrice = num(raw.cost_price);
  if (costPrice < 0) throw new Error(`Service row ${row}: cost price cannot be negative.`);
  if (!opts.canSeeCost) {
    const prev = raw.id ? previousById.get(Number(raw.id)) : null;
    costPrice = prev ? num(prev.cost_price) : 0;
  }

  let details = null;
  if (raw.details && typeof raw.details === 'object') {
    const kept = {};
    for (const k of UMRAH_DETAIL_KEYS) {
      const v = raw.details[k];
      if (v !== undefined && v !== null && String(v).trim() !== '') kept[k] = typeof v === 'number' ? v : String(v).trim();
    }
    if (Object.keys(kept).length) details = JSON.stringify(kept);
  }

  return {
    // Only an id that really belongs to this quotation is kept; the row is then updated in place (stable ids).
    id: raw.id && previousById.has(Number(raw.id)) ? Number(raw.id) : null,
    category: CATEGORIES.includes(raw.category) ? raw.category : 'Other',
    name,
    description: blankToNull(raw.description),
    service_date: blankToNull(raw.service_date),
    quantity,
    unit: blankToNull(raw.unit),
    unit_price: unitPrice,
    discount: r2(discount),
    line_total: r2(gross - discount),
    cost_price: costPrice,
    details
  };
}

/**
 * Validates the merged header + service rows and works out every total.
 * `m` is the full merged record (existing row overlaid with the payload on update).
 * Returns { row, items } where `row` has only the columns to write.
 */
function finalise(m, itemsIn, opts, previousById) {
  if (!m.customer_id) throw new Error('A customer must be selected.');
  if (m.status && !STATUSES.includes(m.status)) throw new Error('Invalid quotation status.');
  if (m.quotation_type && !TYPES.includes(m.quotation_type)) throw new Error('Invalid quotation type.');
  if (m.travel_class && !TRAVEL_CLASSES.includes(m.travel_class)) throw new Error('Invalid travel class.');
  if (m.sent_via && !SENT_VIA.includes(m.sent_via)) throw new Error('Invalid "sent via" option.');
  if (m.travel_date_from && m.travel_date_to && new Date(m.travel_date_to) < new Date(m.travel_date_from)) {
    throw new Error('Travel end date cannot be before the start date.');
  }
  if (m.quotation_date && m.valid_until && m.valid_until < m.quotation_date) {
    throw new Error('"Valid until" cannot be before the quotation date.');
  }
  for (const field of ['adults', 'children', 'infants']) {
    const v = m[field] === null || m[field] === undefined || m[field] === '' ? 0 : Number(m[field]);
    if (!Number.isInteger(v) || v < 0) throw new Error(`Number of ${field} must be a whole number, zero or more.`);
    m[field] = v;
  }
  if (m.total_nights !== null && m.total_nights !== undefined && m.total_nights !== '') {
    const n = Number(m.total_nights);
    if (!Number.isInteger(n) || n < 0) throw new Error('Total nights must be a whole number, zero or more.');
    m.total_nights = n;
  } else if (m.travel_date_from && m.travel_date_to) {
    m.total_nights = nightsBetween(m.travel_date_from, m.travel_date_to);
  } else {
    m.total_nights = null;
  }

  const tax = num(m.tax);
  if (tax < 0) throw new Error('Taxes / additional charges cannot be negative.');

  let items = null;
  let subtotal; let discount; let total; let cost; let hasCost;
  let discountType = m.discount_type === 'percent' ? 'percent' : 'amount';
  let discountValue = num(m.discount_value);

  if (Array.isArray(itemsIn)) {
    if (itemsIn.length === 0) throw new Error('Add at least one service row to the quotation.');
    items = itemsIn.map((it, i) => normaliseItem(it, i, opts, previousById));
    subtotal = r2(items.reduce((s, it) => s + it.line_total, 0));
    if (discountValue < 0) throw new Error('Overall discount cannot be negative.');
    if (discountType === 'percent' && discountValue > 100) throw new Error('Overall discount cannot be more than 100%.');
    discount = discountType === 'percent' ? r2((subtotal * discountValue) / 100) : r2(discountValue);
    if (discount > subtotal + 0.0001) throw new Error('Overall discount cannot be more than the subtotal.');
    total = r2(subtotal - discount + tax);
    cost = r2(items.reduce((s, it) => s + it.quantity * it.cost_price, 0));
    hasCost = items.some((it) => it.cost_price > 0);
  } else {
    // Older callers that only pass a single selling price (no service rows).
    total = num(m.selling_price);
    if (total < 0 || num(m.cost) < 0) throw new Error('Cost and selling price cannot be negative.');
    subtotal = total;
    discount = num(m.discount);
    discountType = 'amount';
    discountValue = discount;
    cost = num(m.cost);
    hasCost = cost > 0;
  }

  const advance = num(m.advance_required);
  if (advance < 0) throw new Error('Advance required cannot be negative.');
  if (advance > total + 0.0001) throw new Error('Advance required cannot be more than the quotation total.');

  // Sending a quotation stamps the time if the person did not enter one.
  if (m.status === 'Sent' && !m.sent_at) m.sent_at = localNow();

  const row = {
    ...Object.fromEntries(HEADER_FIELDS.map((f) => [f, m[f] === undefined ? null : m[f]])),
    tax,
    discount_type: discountType,
    discount_value: discountValue,
    advance_required: r2(advance),
    subtotal,
    discount,
    selling_price: total,
    balance_due: r2(total - advance),
    cost,
    expected_profit: hasCost ? r2(total - cost) : null
  };
  return { row, items };
}

/**
 * Saves the service rows. Rows that already exist (matched by id) are updated in place so their ids - and the
 * internal cost a limited user cannot see - survive; new rows are inserted; rows no longer sent are deleted.
 */
function saveItems(db, quotationId, items) {
  const insert = db.prepare(
    `INSERT INTO quotation_items (quotation_id, sort_order, category, name, description, service_date, quantity, unit, unit_price, discount, line_total, cost_price, details)
     VALUES (@quotation_id, @sort_order, @category, @name, @description, @service_date, @quantity, @unit, @unit_price, @discount, @line_total, @cost_price, @details)`
  );
  const updateRow = db.prepare(
    `UPDATE quotation_items SET sort_order = @sort_order, category = @category, name = @name, description = @description,
       service_date = @service_date, quantity = @quantity, unit = @unit, unit_price = @unit_price, discount = @discount,
       line_total = @line_total, cost_price = @cost_price, details = @details
     WHERE id = @id AND quotation_id = @quotation_id`
  );
  const kept = [];
  items.forEach((it, i) => {
    const params = { ...it, quotation_id: quotationId, sort_order: i };
    if (it.id) { updateRow.run(params); kept.push(it.id); } else { const { id, ...rest } = params; kept.push(Number(insert.run(rest).lastInsertRowid)); }
  });
  const existing = db.prepare('SELECT id FROM quotation_items WHERE quotation_id = ?').all(quotationId).map((r) => r.id);
  const del = db.prepare('DELETE FROM quotation_items WHERE id = ?');
  for (const id of existing) if (!kept.includes(id)) del.run(id);
}

const IMAGE_SLOTS = ['main', 'departure', 'return'];
const MAX_IMAGE_CHARS = 6 * 1024 * 1024; // ~4.5 MB of picture; the screen shrinks pictures before sending

/** images: { main, departure, return } - a data-URI string sets the picture, null/'' removes it, undefined keeps it. */
function saveImages(db, quotationId, images) {
  if (!images || typeof images !== 'object') return;
  for (const slot of IMAGE_SLOTS) {
    const v = images[slot];
    if (v === undefined) continue;
    if (v === null || v === '') { db.prepare('DELETE FROM quotation_images WHERE quotation_id = ? AND slot = ?').run(quotationId, slot); continue; }
    if (typeof v !== 'string' || !/^data:image\/(png|jpeg|webp);base64,/.test(v)) throw new Error('Flight picture must be a PNG, JPG or WEBP image.');
    if (v.length > MAX_IMAGE_CHARS) throw new Error('Flight picture is too large. Please use a smaller screenshot.');
    db.prepare('INSERT INTO quotation_images (quotation_id, slot, data) VALUES (?, ?, ?) ON CONFLICT(quotation_id, slot) DO UPDATE SET data = excluded.data').run(quotationId, slot, v);
  }
}

function getImages(db, quotationId) {
  const out = { main: null, departure: null, return: null };
  for (const r of db.prepare('SELECT slot, data FROM quotation_images WHERE quotation_id = ?').all(quotationId)) out[r.slot] = r.data;
  return out;
}

function list({ search = '', status = 'All', type = 'All', page = 1, pageSize = 15 } = {}) {
  const db = getDb();
  expireOverdue(db);
  const conditions = [];
  const params = {};

  if (search && search.trim()) {
    conditions.push(`(q.quotation_number LIKE @q OR c.full_name LIKE @q OR q.destination LIKE @q OR q.customer_phone LIKE @q)`);
    params.q = `%${search.trim()}%`;
  }
  if (status && status !== 'All') { conditions.push('q.status = @status'); params.status = status; }
  if (type && type !== 'All') { conditions.push('q.quotation_type = @type'); params.type = type; }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS c FROM quotations q JOIN customers c ON c.id = q.customer_id ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;

  const rows = db
    .prepare(
      `SELECT q.*, c.full_name AS customer_name, s.name AS supplier_name
       FROM quotations q
       JOIN customers c ON c.id = q.customer_id
       LEFT JOIN suppliers s ON s.id = q.supplier_id
       ${where} ORDER BY q.created_at DESC, q.id DESC LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset })
    .map((r) => ({ ...r, advance_received: advanceReceived(db, r.id) }));

  return { rows, total, page, pageSize };
}

/** Advance money received against a quotation (still held, or already moved onto its booking). */
function advanceReceived(db, quotationId) {
  return r2(db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE quotation_id = ?').get(quotationId).s);
}

function get(id) {
  const db = getDb();
  expireOverdue(db);
  const row = db
    .prepare(
      `SELECT q.*, c.full_name AS customer_name, s.name AS supplier_name,
              b.booking_code AS converted_booking_code, rb.booking_code AS booking_code,
              l.lead_code AS lead_code, u.full_name AS prepared_by_name
       FROM quotations q
       JOIN customers c ON c.id = q.customer_id
       LEFT JOIN suppliers s ON s.id = q.supplier_id
       LEFT JOIN bookings b ON b.id = q.converted_booking_id
       LEFT JOIN bookings rb ON rb.id = q.booking_id
       LEFT JOIN leads l ON l.id = q.lead_id
       LEFT JOIN users u ON u.id = q.created_by
       WHERE q.id = ?`
    )
    .get(id);
  if (!row) throw new Error('Quotation not found.');

  const items = db
    .prepare('SELECT * FROM quotation_items WHERE quotation_id = ? ORDER BY sort_order, id')
    .all(id)
    .map((it) => {
      let details = {};
      try { details = it.details ? JSON.parse(it.details) : {}; } catch (_) { details = {}; }
      return { ...it, details };
    });

  const travellers = db
    .prepare(`SELECT t.* FROM quotation_travellers qt JOIN travellers t ON t.id = qt.traveller_id WHERE qt.quotation_id = ?`)
    .all(id);

  return { ...row, items, travellers, flight_images: getImages(db, id), advance_received: advanceReceived(db, id) };
}

/** Inquiry choices for new quotations and customer-scoped references for earlier clients. */
function referenceOptions({ customer_id, inquiries } = {}) {
  const db = getDb();
  if (inquiries) {
    const leads = db.prepare(`SELECT id, lead_code, full_name, phone, destination, travel_date, service_type
      FROM leads ORDER BY created_at DESC, id DESC`).all().map(l => ({
      id: l.id, phone: l.phone, destination: l.destination, travel_date: l.travel_date,
      label: [l.lead_code, l.full_name, l.phone, l.service_type, l.destination].filter(Boolean).join(' · ')
    }));
    return { inquiries: true, leads };
  }
  if (!customer_id) return { bookings: [], leads: [] };
  const customer = db.prepare('SELECT phone, whatsapp FROM customers WHERE id = ?').get(customer_id);
  const bookings = db
    .prepare(`SELECT id, booking_code, booking_type, destination FROM bookings WHERE customer_id = ? ORDER BY created_at DESC LIMIT 100`)
    .all(customer_id)
    .map((b) => ({ id: b.id, label: `${b.booking_code} — ${[b.booking_type, b.destination].filter(Boolean).join(' · ')}` }));

  const phones = [customer && customer.phone, customer && customer.whatsapp].filter(Boolean);
  const leads = db
    .prepare(
      `SELECT id, lead_code, service_type, destination, travel_date FROM leads
       WHERE converted_customer_id = @c ${phones.length ? 'OR phone IN (' + phones.map((_, i) => `@p${i}`).join(',') + ')' : ''}
       ORDER BY created_at DESC LIMIT 100`
    )
    .all({ c: customer_id, ...Object.fromEntries(phones.map((p, i) => [`p${i}`, p])) })
    .map((l) => ({
      id: l.id,
      label: `${l.lead_code} — ${[l.service_type, l.destination].filter(Boolean).join(' · ') || 'Inquiry'}`,
      destination: l.destination, travel_date: l.travel_date, service_type: l.service_type
    }));
  return { bookings, leads };
}

function mergeForSave(base, payload, opts) {
  const m = { ...base };
  for (const f of [...HEADER_FIELDS, ...PRICING_INPUTS, 'selling_price', 'discount']) {
    if (payload[f] !== undefined) m[f] = payload[f];
  }
  if (opts.canSeeCost && payload.cost !== undefined) m.cost = payload.cost;
  for (const f of HEADER_FIELDS) if (typeof m[f] === 'string' && !NULLABLE_ID_FIELDS.includes(f)) m[f] = blankToNull(m[f]);
  for (const f of NULLABLE_ID_FIELDS) m[f] = m[f] === '' || m[f] === undefined || m[f] === null ? null : Number(m[f]);
  return m;
}

// Lock the inquiry and link its customer only if the quotation itself saves successfully.
function withInquiry(payload, save) {
  const db = getDb();
  return db.transaction(() => {
    const id = Number(payload.lead_id);
    if (!Number.isSafeInteger(id) || id < 1 || !db.prepare('SELECT id FROM leads WHERE id = ? FOR UPDATE').get(id))
      throw new Error('Select a valid inquiry.');
    const { customerId } = require('./leadService').convertToCustomer(id);
    return save({ ...payload, lead_id: id, customer_id: customerId, booking_id: null });
  })();
}

function create(payload, opts = {}) {
  return withInquiry(payload, linked => createLinked(linked, opts));
}

function createLinked(payload, opts) {
  const options = { canSeeCost: opts.canSeeCost !== false, userId: opts.userId || null };
  const db = getDb();

  const m = mergeForSave(
    { status: 'Draft', currency: currencyService.getCurrency(), quotation_type: 'Custom Package', quotation_date: localToday(), adults: 1, children: 0, infants: 0, cost: 0 },
    payload, options
  );
  if (!m.quotation_date) m.quotation_date = localToday();
  if (!options.canSeeCost) m.cost = 0;
  const { row, items } = finalise(m, payload.items, options, new Map());

  if (!db.prepare('SELECT id FROM customers WHERE id = ?').get(row.customer_id)) throw new Error('Selected customer does not exist.');

  const tx = db.transaction(() => {
    const number = nextQuotationNumber(db);
    const cols = ['quotation_number', 'created_by', 'revision_number', ...Object.keys(row)];
    const result = db
      .prepare(`INSERT INTO quotations (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`)
      .run({ ...row, quotation_number: number, created_by: options.userId, revision_number: 0 });
    const quotationId = result.lastInsertRowid;

    if (items) saveItems(db, quotationId, items);
    saveImages(db, quotationId, payload.flight_images);

    if (Array.isArray(payload.traveller_ids)) {
      for (const travellerId of payload.traveller_ids) {
        db.prepare('INSERT INTO quotation_travellers (quotation_id, traveller_id) VALUES (?, ?)').run(quotationId, travellerId);
      }
    }

    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Quotation Created', 'quotation', ?, ?)`)
      .run(quotationId, `Quotation ${number} created`);
    leadPipeline.onQuotationStatus(db, { id: quotationId, lead_id: row.lead_id, quotation_number: number }, row.status);
    autoWork.onQuotationStatus(db, quotationId, row.status);
    return quotationId;
  });

  return { id: tx() };
}

function update(id, payload, opts = {}) {
  const options = { canSeeCost: opts.canSeeCost !== false, userId: opts.userId || null };
  const db = getDb();
  const existing = db.prepare('SELECT * FROM quotations WHERE id = ?').get(id);
  if (!existing) throw new Error('Quotation not found.');
  if (existing.status === 'Converted') throw new Error('A converted quotation cannot be edited.');

  if (payload.lead_id && Number(payload.lead_id) !== Number(existing.lead_id)) {
    return withInquiry(payload, linked => updateLinked(id, linked, options, existing, db));
  }
  return updateLinked(id, { ...payload, customer_id: existing.customer_id, lead_id: existing.lead_id, booking_id: existing.booking_id }, options, existing, db);
}

function updateLinked(id, payload, options, existing, db) {
  const previousById = new Map(db.prepare('SELECT id, cost_price FROM quotation_items WHERE quotation_id = ?').all(id).map((r) => [r.id, r]));
  const m = mergeForSave(existing, payload, options);
  if (m.status === 'Converted') m.status = existing.status; // only convertToBooking may set this
  if (!m.quotation_date) m.quotation_date = localToday();
  const { row, items } = finalise(m, payload.items, options, previousById);

  const tx = db.transaction(() => {
    const sets = Object.keys(row).map((c) => `${c} = @${c}`);
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE quotations SET ${sets.join(', ')} WHERE id = @id`).run({ ...row, id });

    if (items) saveItems(db, id, items);
    saveImages(db, id, payload.flight_images);

    const statusNote = existing.status !== row.status ? ` (status ${existing.status} → ${row.status})` : '';
    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Quotation Updated', 'quotation', ?, ?)`)
      .run(id, `Quotation ${existing.quotation_number} updated${statusNote}`);
    if (existing.status !== row.status) {
      leadPipeline.onQuotationStatus(
        db, { id, lead_id: row.lead_id !== undefined ? row.lead_id : existing.lead_id, quotation_number: existing.quotation_number }, row.status
      );
      autoWork.onQuotationStatus(db, id, row.status);
    }
  });
  tx();
  return { success: true };
}

/**
 * One-click status change for the moments that drive the pipeline: sent to the customer, accepted, rejected.
 * (Expired is set by the clock and Converted by convertToBooking; Draft comes back through revise.) The lead follows.
 */
function setStatus(id, status) {
  if (!['Sent', 'Accepted', 'Rejected'].includes(status)) throw new Error('Status can only be set to Sent, Accepted or Rejected here.');
  const db = getDb();
  const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(id);
  if (!q) throw new Error('Quotation not found.');
  if (q.status === 'Converted') throw new Error('A converted quotation cannot be changed.');
  if (q.status === status) return { success: true };
  const tx = db.transaction(() => {
    const sentAt = status === 'Sent' && !q.sent_at ? new Date().toISOString().slice(0, 16).replace('T', ' ') : q.sent_at;
    db.prepare(`UPDATE quotations SET status = ?, sent_at = ?, updated_at = datetime('now') WHERE id = ?`).run(status, sentAt, id);
    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Quotation Updated', 'quotation', ?, ?)`)
      .run(id, `Quotation ${q.quotation_number} updated (status ${q.status} → ${status})`);
    leadPipeline.onQuotationStatus(db, q, status);
    autoWork.onQuotationStatus(db, id, status);
  });
  tx();
  return { success: true };
}

/**
 * Starts a new revision of the same quotation: the revision number goes up, the status goes back to Draft so it
 * is re-sent, and the previous total is kept in the audit log. The quotation number stays the same.
 */
function revise(id) {
  const db = getDb();
  const q = db.prepare('SELECT * FROM quotations WHERE id = ?').get(id);
  if (!q) throw new Error('Quotation not found.');
  if (q.status === 'Converted') throw new Error('A converted quotation cannot be revised.');
  const next = (q.revision_number || 0) + 1;
  db.transaction(() => {
    db.prepare(`UPDATE quotations SET revision_number = ?, status = 'Draft', sent_at = NULL, sent_via = NULL, updated_at = datetime('now') WHERE id = ?`).run(next, id);
    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Quotation Revised', 'quotation', ?, ?)`)
      .run(id, `Quotation ${q.quotation_number} revised to Rev ${next} (previous total ${currencyService.getCurrency()} ${q.selling_price}, status ${q.status})`);
  })();
  return { revision_number: next };
}

/**
 * Converts a quotation into a booking, reusing customer, travellers, dates, destination, total and notes without
 * re-entering them. Nothing is recorded as paid: the advance on a quotation is only a proposed payment term, and
 * real receipts are entered in Payments.
 */
function convertToBooking(id) {
  const db = getDb();
  const quotation = db.prepare('SELECT * FROM quotations WHERE id = ?').get(id);
  if (!quotation) throw new Error('Quotation not found.');
  if (quotation.status === 'Converted') return { bookingId: quotation.converted_booking_id, alreadyConverted: true };

  // Workflow rule: a booking is made from a quotation the customer has ACCEPTED, not from one that was merely sent.
  // Agencies that book first and paper it later can switch the rule off in Settings (require_accepted_quotation = 0).
  if (quotation.status !== 'Accepted' && require('./settingsService').get('require_accepted_quotation', '1') !== '0') {
    throw new Error(`Only an Accepted quotation can become a booking (this one is ${quotation.status}). Mark it Accepted when the customer agrees.`);
  }

  const bookingService = require('./bookingService');
  const carry = require('./quotationConversion');
  const full = get(id); // items (with their details), images and travellers
  const bookingType = BOOKING_TYPE_FOR[quotation.quotation_type] || 'Custom';

  const tx = db.transaction(() => {
    const passengers = (quotation.adults || 0) + (quotation.children || 0) + (quotation.infants || 0);
    const data = carry.readQuotation(full);
    // Built on a saved Package? Then the booking is linked to it too, and the package's components (with their
    // supplier and cost) become the booking's flight / hotel / visa / transport / ziyarat rows.
    const packageId = carry.usablePackageId(data.packageId, bookingType);
    const { id: bookingId } = bookingService.create({
      customer_id: quotation.customer_id,
      booking_type: bookingType,
      package_id: packageId || undefined,
      destination: quotation.destination,
      departure_date: quotation.travel_date_from,
      return_date: quotation.travel_date_to,
      number_of_passengers: passengers > 0 ? passengers : 1,
      total_price: quotation.selling_price,
      status: 'Pending',
      // The agent who brought the inquiry stays on the sale, so the commission is created without anyone retyping it.
      agent_id: leadAgentId(db, quotation.lead_id),
      // The group departure chosen on the quotation: the seats are reserved with the booking (a full Hajj group refuses it).
      ...groupFor(db, quotation, bookingType),
      notes: [quotation.notes, `Converted from quotation ${quotation.quotation_number}`].filter(Boolean).join('\n')
    },quotation.infants||quotation.children?{lap:Number(quotation.infants||0),party:['Adult','Child','Infant'].flatMap((kind,i)=>{
      const count=Number([quotation.adults,quotation.children,quotation.infants][i]||0)
      if(!Number.isInteger(count)||count<0||count>100000)throw Error('Check passenger counts.')
      return Array.from({length:count},()=>({kind}))
    })}:null);
    db.prepare('UPDATE bookings SET currency = ? WHERE id = ?').run(currencyService.getCurrency(db), bookingId);

    // The quotation's own facts go onto the booking's service rows (merged with the package rows, never duplicated).
    const counts = { hotels: 0, transport: 0, ziyarat: 0, visa: 0, flights: 0, other: 0 };
    const paxSell = r2(data.pax.reduce((a, p) => a + p.sell, 0));
    const paxCost = r2(data.pax.reduce((a, p) => a + p.cost, 0));
    const hotelIds = carry.carryHotels(db, bookingId, full, data.hotels, counts);
    carry.carryTransport(db, bookingId, full, data.info, counts);
    carry.carryZiyarat(db, bookingId, full, data.info, counts);
    // A Visa / Flight quotation is priced per traveller on that service itself, so the price lands on its row.
    carry.carryVisa(db, bookingId, full, data.info, quotation.quotation_type === 'Visa' ? paxSell : 0, paxCost, counts);
    carry.carryFlights(db, bookingId, full, { flights: FLIGHT_TYPES.includes(quotation.quotation_type) }, quotation.quotation_type === 'Flight' ? paxSell : 0, paxCost, counts);
    carry.carryPricedRows(bookingId, full, data.rows, counts, hotelIds);

    const travellerIds = db.prepare('SELECT traveller_id FROM quotation_travellers WHERE quotation_id = ?').all(id);
    const holder = bookingMembers.leadOf(db, bookingId);
    for (const { traveller_id } of travellerIds) {
      // the booking holder is the lead already: a quotation traveller that is the holder typed in again only fills the holder's blanks
      const person = db.prepare('SELECT * FROM travellers WHERE id = ?').get(traveller_id);
      if (holder && person && bookingMembers.isLeadDuplicate(holder, person)) { leadMerge.absorbIdentity(db, holder.id, person); continue; }
      db.prepare('INSERT INTO booking_travellers (booking_id, traveller_id) VALUES (?, ?)').run(bookingId, traveller_id);
    }

    db.prepare(`UPDATE quotations SET status = 'Converted', converted_booking_id = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(bookingId, id);

    // Advance money already taken against this quotation now belongs to the booking: the booking shows it as paid, its
    // invoice carries it, and it can no longer be handed out to another invoice. (An advance already applied
    // elsewhere is left alone.)
    const held = db.prepare(
      `SELECT p.id, p.amount FROM payments p
       WHERE p.quotation_id = ? AND p.booking_id IS NULL AND p.invoice_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM advance_applications a WHERE a.payment_id = p.id)
         AND NOT EXISTS (SELECT 1 FROM payments r WHERE r.advance_source_id=p.id)`
    ).all(id);
    if (held.length) {
      const moved = r2(held.reduce((a, p) => a + p.amount, 0));
      for (const p of held) db.prepare('UPDATE payments SET booking_id = ? WHERE id = ?').run(bookingId, p.id);
      require('./bookingPaidSync').apply(db, bookingId, moved);
      db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Advance Moved To Booking', 'booking', ?, ?)`)
        .run(bookingId, `${moved} advance received on ${quotation.quotation_number} moved onto the booking`);
    }
    leadPipeline.onQuotationStatus(db, quotation, 'Converted');
    autoWork.onQuotationStatus(db, id, 'Converted');

    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Quotation Converted', 'quotation', ?, ?)`)
      .run(id, `Quotation ${quotation.quotation_number} converted to booking #${bookingId}`);
    db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Booking Filled From Quotation', 'booking', ?, ?)`)
      .run(bookingId, `From ${quotation.quotation_number}: Hotels:${counts.hotels} Flights:${counts.flights} Visa:${counts.visa} Transport:${counts.transport} Ziyarat:${counts.ziyarat} Other:${counts.other}` + (packageId ? ` (package #${packageId} linked)` : ''));

    return bookingId;
  });

  return { bookingId: tx(), alreadyConverted: false };
}

function remove(id) {
  const db = getDb();
  const quotation = db.prepare('SELECT status, quotation_number FROM quotations WHERE id = ?').get(id);
  if (!quotation) throw new Error('Quotation not found.');
  if (quotation.status === 'Converted') throw new Error('A converted quotation cannot be deleted.');
  if (advanceReceived(db, id) > 0) throw new Error('This quotation has an advance payment recorded against it, so it cannot be deleted. Refund or reassign the advance first.');
  autoWork.purge(db, { quotationId: id });
  db.prepare('DELETE FROM quotations WHERE id = ?').run(id);
  db.prepare(`INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Record Deleted', 'quotation', ?, ?)`)
    .run(id, `Quotation ${quotation.quotation_number} deleted`);
  return { success: true };
}

/** Dropdown values for the screen, so the lists live in one place. */
function meta() {
  return { statuses: STATUSES, types: TYPES, travelClasses: TRAVEL_CLASSES, categories: CATEGORIES, sentVia: SENT_VIA };
}

module.exports = {
  STATUSES, TYPES, TRAVEL_CLASSES, CATEGORIES, SENT_VIA,
  list, get, create, update, setStatus, revise, convertToBooking, remove, referenceOptions, meta
};
