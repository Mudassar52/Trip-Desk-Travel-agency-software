const { getDb } = require('../../src/database/db');
const money = require('./money');

/** What a tour costs and sells for, component by component (per seat). The tour's package price can be set from the total. */
const TYPES = ['Flight', 'Hotel', 'Transport', 'Visa', 'Meals', 'Guide', 'Activities', 'Insurance', 'Other'];

function tour(db, id) {
  const t = db.prepare('SELECT id, total_seats, available_seats, package_price FROM tours WHERE id = ?').get(id);
  if (!t) throw new Error('Tour not found.');
  return t;
}
function check(p) {
  if (!p.component_type || !String(p.component_type).trim()) throw new Error('Choose what kind of cost this is.');
  const cost = money.round2(p.cost || 0); const sell = money.round2(p.selling_price || 0);
  if (cost < 0 || sell < 0) throw new Error('Cost and price cannot be negative.');
  return { cost, sell };
}

function summary(db, tourId) {
  const t = tour(db, tourId);
  const rows = db.prepare('SELECT c.*, s.name AS supplier_name FROM tour_components c LEFT JOIN suppliers s ON s.id = c.supplier_id WHERE c.tour_id = ? ORDER BY c.id').all(tourId);
  const fixed=money.round2(rows.filter(r=>r.fixed_cost).reduce((a,r)=>a+r.cost,0));
  const cost = money.round2(rows.filter(r=>!r.fixed_cost).reduce((a, r) => a + r.cost, 0));
  const selling = money.round2(rows.reduce((a, r) => a + r.selling_price, 0));
  const total = Number(t.total_seats || 0);
  const sold = Math.max(total - Number(t.available_seats == null ? total : t.available_seats), 0);
  const effective=Number(t.package_price)>0?Number(t.package_price):selling;
  const margin = money.round2(effective - cost);
  return {
    components: rows, cost_per_seat: cost, price_per_seat: selling, margin_per_seat: margin,
    effective_price:effective, margin_pct: effective > 0 ? money.round2((margin / effective) * 100) : 0,
    package_price: t.package_price, price_matches: Math.abs(Number(t.package_price || 0) - selling) < 0.005,
    total_seats: total, sold_seats: sold,
    fixed, break_even:margin>0?Math.ceil(fixed/margin):null, forecast_sales:money.round2(effective*sold),forecast_cost:money.round2(fixed+cost*sold),profit_if_full: money.round2(margin * total-fixed), profit_so_far: money.round2(margin * sold-fixed)
  };
}

const list = (tourId) => summary(getDb(), tourId);

function add(tourId, p) {
  const db = getDb(); tour(db, tourId);
  const { cost, sell } = check(p);
  if (p.supplier_id && !db.prepare('SELECT 1 FROM suppliers WHERE id = ?').get(p.supplier_id)) throw new Error('Supplier not found.');
  const id = db.prepare('INSERT INTO tour_components (tour_id, component_type, description, cost, selling_price, supplier_id,fixed_cost) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(tourId, String(p.component_type).trim(), p.description ? String(p.description).trim() : null, cost, sell, p.supplier_id || null,p.fixed_cost===true).lastInsertRowid;
  return { id };
}
function update(id, p) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM tour_components WHERE id = ?').get(id);
  if (!cur) throw new Error('Cost line not found.');
  const m = { ...cur, ...p }; const { cost, sell } = check(m);
  db.prepare('UPDATE tour_components SET component_type = ?, description = ?, cost = ?, selling_price = ?, supplier_id = ?,fixed_cost=? WHERE id = ?')
    .run(String(m.component_type).trim(), m.description || null, cost, sell, m.supplier_id || null,m.fixed_cost===true, id);
  return { success: true };
}
function remove(id) {
  if (!getDb().prepare('DELETE FROM tour_components WHERE id = ?').run(id).changes) throw new Error('Cost line not found.');
  return { success: true };
}
/** Sets the tour's package price to the total of the component prices. */
function applyPrice(tourId) {
  const db = getDb(); tour(db, tourId);
  const s = summary(db, tourId);
  if (!s.components.length) throw new Error('Add at least one cost line first.');
  db.prepare('UPDATE tours SET package_price = ? WHERE id = ?').run(s.price_per_seat, tourId);
  return list(tourId);
}
/** Copies the components of a package from the catalogue (only into a tour with no lines yet). */
function importFromPackage(tourId, packageId) {
  const db = getDb(); tour(db, tourId);
  if (!db.prepare('SELECT 1 FROM packages WHERE id = ?').get(packageId)) throw new Error('Package not found.');
  if (db.prepare('SELECT COUNT(*) AS c FROM tour_components WHERE tour_id = ?').get(tourId).c) throw new Error('This tour already has cost lines. Remove them first.');
  const src = db.prepare('SELECT component_type, description, cost, selling_price, supplier_id FROM package_components WHERE package_id = ? ORDER BY id').all(packageId);
  if (!src.length) throw new Error('That package has no components to copy.');
  const ins = db.prepare('INSERT INTO tour_components (tour_id, component_type, description, cost, selling_price, supplier_id) VALUES (?, ?, ?, ?, ?, ?)');
  db.transaction(() => { for (const c of src) ins.run(tourId, c.component_type, c.description, c.cost, c.selling_price, c.supplier_id); })();
  return list(tourId);
}

module.exports = { TYPES, list, add, update, remove, applyPrice, importFromPackage };
