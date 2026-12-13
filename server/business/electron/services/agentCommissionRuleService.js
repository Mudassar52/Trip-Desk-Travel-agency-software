const { getDb } = require('../../src/database/db');
const money = require('./money');

/**
 * Per-booking-type commission rates for an agent (e.g. 5% on Umrah, 2% on Flight, a fixed 3,000 per Tour). A new commission
 * uses the agent's rule for the booking's type when one exists, otherwise the agent's default rate. As before, the rate is
 * copied onto the commission when it is created, so changing a rule never rewrites a commission already promised.
 */
function agent(db, id) {
  const a = db.prepare('SELECT id, name FROM agents WHERE id = ?').get(id);
  if (!a) throw new Error('Agent not found.');
  return a;
}
function list(agentId) {
  const db = getDb(); agent(db, agentId);
  return db.prepare('SELECT * FROM agent_commission_rules WHERE agent_id = ? ORDER BY booking_type COLLATE NOCASE').all(agentId);
}
function save(agentId, p) {
  const db = getDb(); agent(db, agentId);
  const type = String(p.booking_type || '').trim();
  if (!type) throw new Error('Choose the booking type this rate is for.');
  if (!['Percentage', 'Fixed'].includes(p.commission_type)) throw new Error('Commission type must be Percentage or Fixed.');
  const value = money.round2(p.commission_value);
  if (!(Number(p.commission_value) >= 0)) throw new Error('Commission value cannot be negative.');
  if (p.commission_type === 'Percentage' && value > 100) throw new Error('A percentage commission cannot be more than 100.');
  const existing = db.prepare('SELECT id FROM agent_commission_rules WHERE agent_id = ? AND LOWER(booking_type) = LOWER(?)').get(agentId, type);
  if (existing) { db.prepare('UPDATE agent_commission_rules SET commission_type = ?, commission_value = ? WHERE id = ?').run(p.commission_type, value, existing.id); return { id: existing.id, updated: true }; }
  return { id: db.prepare('INSERT INTO agent_commission_rules (agent_id, booking_type, commission_type, commission_value) VALUES (?, ?, ?, ?)').run(agentId, type, p.commission_type, value).lastInsertRowid, updated: false };
}
function remove(id) {
  if (!getDb().prepare('DELETE FROM agent_commission_rules WHERE id = ?').run(id).changes) throw new Error('Rate not found.');
  return { success: true };
}
/** The rate a new commission should start from: the type's rule, else the agent's default. */
function resolve(db, agentId, bookingType) {
  const a = db.prepare('SELECT commission_type, commission_value FROM agents WHERE id = ?').get(agentId);
  if (!a) return null;
  const rule = bookingType ? db.prepare('SELECT commission_type, commission_value FROM agent_commission_rules WHERE agent_id = ? AND LOWER(booking_type) = LOWER(?)').get(agentId, bookingType) : null;
  return rule ? { type: rule.commission_type, value: rule.commission_value, source: 'rule' } : { type: a.commission_type, value: a.commission_value, source: 'default' };
}

module.exports = { list, save, remove, resolve };
