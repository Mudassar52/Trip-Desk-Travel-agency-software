const { getDb } = require('../../src/database/db');
const money = require('./money');
const packageService = require('./packageService');

/**
 * Agent price lists. A package has one list (selling) price; an agent can be given their own price for it:
 *   - per package:  a fixed price, or a discount (percent or amount) off the list price;
 *   - a default for all packages the agent has no rule for: a discount (percent or amount) only.
 * The price used for an agent's booking is: the package rule, else the agent's default, else the list price.
 * A price that would be below the package's estimated cost is flagged (below_cost), never blocked.
 */
const TYPES = ['Fixed price', 'Discount percent', 'Discount amount'];

function agent(db, id) {
  const a = db.prepare('SELECT id, name FROM agents WHERE id = ?').get(id);
  if (!a) throw new Error('Agent not found.');
  return a;
}
function applyRule(rule, listPrice) {
  if (rule.price_type === 'Fixed price') return money.round2(rule.value);
  if (rule.price_type === 'Discount percent') return money.round2(listPrice * (1 - rule.value / 100));
  return money.round2(Math.max(listPrice - rule.value, 0));
}

/** The price this agent pays for this package, how it was worked out, and whether it is under cost. */
function resolve(agentId, packageId) {
  const db = getDb();
  agent(db, agentId);
  const pkg = packageService.get(packageId);
  const list = money.round2(pkg.package_price);
  const own = db.prepare('SELECT * FROM agent_price_rules WHERE agent_id = ? AND package_id = ?').get(agentId, packageId);
  const dflt = own ? null : db.prepare('SELECT * FROM agent_price_rules WHERE agent_id = ? AND package_id IS NULL').get(agentId);
  const rule = own || dflt;
  const price = rule ? applyRule(rule, list) : list;
  return {
    package_id: packageId, package_name: pkg.package_name, currency: pkg.currency, list_price: list, price,
    source: own ? 'package rule' : dflt ? 'agent default' : 'list price', rule: rule ? { price_type: rule.price_type, value: rule.value } : null,
    below_cost: price < money.round2(pkg.estimated_cost || 0)
  };
}

function list(agentId) {
  const db = getDb(); agent(db, agentId);
  const rows = db.prepare('SELECT * FROM agent_price_rules WHERE agent_id = ? ORDER BY package_id IS NOT NULL, package_id').all(agentId);
  return rows.map((r) => {
    if (r.package_id === null) return { ...r, package_name: null };
    try { const x = resolve(agentId, r.package_id); return { ...r, package_name: x.package_name, list_price: x.list_price, price: x.price, currency: x.currency, below_cost: x.below_cost }; }
    catch (_) { return { ...r, package_name: '(package missing)' }; }
  });
}

function save(agentId, p) {
  const db = getDb(); agent(db, agentId);
  if (!TYPES.includes(p.price_type)) throw new Error(`Price type must be one of: ${TYPES.join(', ')}.`);
  const value = money.round2(p.value);
  if (!(Number(p.value) >= 0)) throw new Error('The value cannot be negative.');
  const packageId = p.package_id ? Number(p.package_id) : null;
  if (packageId === null) {
    if (p.price_type === 'Fixed price') throw new Error('A default for all packages must be a discount, not a fixed price. Pick a package for a fixed price.');
  } else {
    const pkg = packageService.get(packageId); // throws "Package not found."
    if (p.price_type === 'Discount amount' && value > money.round2(pkg.package_price)) throw new Error('The discount is more than the package price.');
  }
  if (p.price_type === 'Discount percent' && value > 100) throw new Error('A percentage discount cannot be more than 100.');
  const existing = packageId === null
    ? db.prepare('SELECT id FROM agent_price_rules WHERE agent_id = ? AND package_id IS NULL').get(agentId)
    : db.prepare('SELECT id FROM agent_price_rules WHERE agent_id = ? AND package_id = ?').get(agentId, packageId);
  if (existing) { db.prepare('UPDATE agent_price_rules SET price_type = ?, value = ? WHERE id = ?').run(p.price_type, value, existing.id); return { id: existing.id, updated: true }; }
  return { id: db.prepare('INSERT INTO agent_price_rules (agent_id, package_id, price_type, value) VALUES (?, ?, ?, ?)').run(agentId, packageId, p.price_type, value).lastInsertRowid, updated: false };
}

function remove(id) {
  if (!getDb().prepare('DELETE FROM agent_price_rules WHERE id = ?').run(id).changes) throw new Error('Price rule not found.');
  return { success: true };
}

module.exports = { TYPES, resolve, list, save, remove };
