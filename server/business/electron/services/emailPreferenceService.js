const { getDb } = require('../../src/database/db');

/** Customer communication preferences (Email project, Phase 4). do_not_email blocks every AUTOMATED email and warns on manual ones. */
const isBlocked = (customerId) => !!customerId && !!getDb().prepare('SELECT 1 FROM email_preferences WHERE customer_id = ? AND do_not_email = 1').get(customerId);
const get = (customerId) => ({ customer_id: Number(customerId), do_not_email: isBlocked(customerId) });
function set(customerId, doNotEmail, userId = null) {
  const db = getDb();
  if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(customerId)) throw new Error('Customer not found.');
  db.prepare(`INSERT INTO email_preferences (customer_id, do_not_email, updated_at) VALUES (?, ?, datetime('now'))
              ON CONFLICT(customer_id) DO UPDATE SET do_not_email = excluded.do_not_email, updated_at = datetime('now')`).run(customerId, doNotEmail ? 1 : 0);
  db.prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)')
    .run(userId || null, 'Email Preference Changed', 'customer', customerId, doNotEmail ? 'Customer will not receive automated emails' : 'Customer may receive automated emails');
  return get(customerId);
}
module.exports = { isBlocked, get, set };
