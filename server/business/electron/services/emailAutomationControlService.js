const { getDb } = require('../../src/database/db');
const settings = require('./emailSettingsService');

/**
 * Automation control plane (Email project, Phase 3). It never sends anything; it only DECIDES what an automated email may do.
 *
 * Priority, highest first (a lower ON can never override a higher OFF):
 *   1 Emergency Pause  2 Master switch  3 Category switch  4 Rule switch  5 Mandatory approval  6 Global mode  7 (Phase 4) recipient/event checks
 * Everything is stored in SQLite and every change is written to the audit log. Safe defaults: master OFF, mode Manual Approval, not paused.
 */
const MODES = { manual: 'Manual Approval', semi: 'Semi-Automatic', auto: 'Fully Automatic' };
const CATEGORIES = [
  { key: 'customer', label: 'Customer' },
  { key: 'invoice_payments', label: 'Invoice & Payments' },
  { key: 'travel', label: 'Travel' },
  { key: 'reports', label: 'Reports (reserved)' }
];
const RULES = [
  ['welcome', 'customer', 'New Customer Welcome Email'], ['inquiry', 'customer', 'Inquiry Received Confirmation'],
  ['quotation', 'customer', 'Quotation Email'], ['booking_confirmation', 'customer', 'Booking Confirmation'],
  ['invoice_created', 'invoice_payments', 'Invoice Created Email'], ['payment_confirmation', 'invoice_payments', 'Payment Confirmation'],
  ['payment_due', 'invoice_payments', 'Payment Due Reminder'], ['payment_overdue', 'invoice_payments', 'Overdue Payment Reminder'],
  ['flight_reminder', 'travel', 'Flight Departure Reminder'], ['hotel_reminder', 'travel', 'Hotel Check-in Reminder'],
  ['visa_update', 'travel', 'Visa Status Update'], ['umrah_reminder', 'travel', 'Umrah Travel Preparation Reminder']
];

function ensureRules() {
  const ins = getDb().prepare('INSERT OR IGNORE INTO email_automation_rules (rule_key, category, name) VALUES (?, ?, ?)');
  getDb().transaction(() => { for (const r of RULES) ins.run(...r); })();
}

const audit = (userId, action, desc) => getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)').run(userId || null, action, 'email_automation', null, desc);
const flag = (key, dflt) => { const v = settings.plainGet(key, ''); return v === '' ? dflt : v === '1'; };
const setFlag = (key, on) => settings.plainSet(key, on ? '1' : '0');

function getState() {
  ensureRules();
  const mode = settings.plainGet('automation_mode', 'manual');
  const cats = Object.fromEntries(CATEGORIES.map((c) => [c.key, flag(`automation_category_${c.key}`, true)]));
  const rules = getDb().prepare('SELECT rule_key, category, name, is_enabled, always_requires_approval FROM email_automation_rules ORDER BY id').all()
    .map((r) => ({ ...r, is_enabled: !!r.is_enabled, always_requires_approval: !!r.always_requires_approval }));
  const master = flag('automation_master', false); const paused = flag('automation_paused', false);
  const state = {
    master, paused, mode: MODES[mode] ? mode : 'manual', modeLabel: MODES[MODES[mode] ? mode : 'manual'], categories: cats, rules,
    lastModeChange: settings.plainGet('automation_mode_changed_at', '') || null, lastModeChangeBy: settings.plainGet('automation_mode_changed_by', '') || null,
    status: paused ? 'Paused (emergency)' : (master ? 'Running' : 'Off')
  };
  state.rules = rules.map((r) => ({ ...r, effective: ruleStatus(state, r) }));
  return state;
}

/** Plain-language state of one rule given the higher levels, e.g. "Off - category is off". */
function ruleStatus(state, r) {
  if (state.paused) return 'Blocked - emergency pause is on';
  if (!state.master) return 'Off - master automation is off';
  if (!state.categories[r.category]) return 'Off - its category is off';
  if (!r.is_enabled) return 'Off - this rule is off';
  if (r.always_requires_approval) return 'On - always needs approval';
  return state.mode === 'auto' ? 'On - sends automatically' : 'On - waits for approval';
}

/** True for communications that must ALWAYS be approved by the owner, whatever the mode: cancellations, visa rejections, disputes, unusual payments. */
function isSensitive(ruleKey, facts = {}) {
  if (facts.cancellation || facts.dispute || facts.unusual_payment) return true;
  if (ruleKey === 'visa_update' && /reject|refus|denied|declin/i.test(String(facts.visa_status || ''))) return true;
  return false;
}

/**
 * The decision for one prospective automated email. Returns { allowed, action, reason, level }:
 *   allowed:false -> do nothing (level says which switch stopped it)
 *   action 'approval' -> generate it and put it in Pending Approval;   action 'send' -> may be sent automatically (still subject to Phase 4 checks).
 */
function decide(ruleKey, facts = {}) {
  const s = getState();
  const rule = s.rules.find((r) => r.rule_key === ruleKey);
  if (!rule) return { allowed: false, level: 'rule', reason: 'Unknown automation rule.' };
  if (s.paused) return { allowed: false, level: 'pause', reason: 'Emergency pause is on.' };
  if (!s.master) return { allowed: false, level: 'master', reason: 'Master automation is off.' };
  if (!s.categories[rule.category]) return { allowed: false, level: 'category', reason: 'The category is switched off.' };
  if (!rule.is_enabled) return { allowed: false, level: 'rule', reason: 'This automation is switched off.' };
  if (rule.always_requires_approval) return { allowed: true, action: 'approval', level: 'rule_approval', reason: 'This rule always needs approval.' };
  if (isSensitive(ruleKey, facts)) return { allowed: true, action: 'approval', level: 'sensitive', reason: 'Sensitive communication: the owner must approve it.' };
  return { allowed: true, action: s.mode === 'auto' ? 'send' : 'approval', level: 'mode', reason: `${s.modeLabel} mode.` };
}

const who = (u) => (u && u.fullName) || 'user';
function setMaster(on, user) {
  setFlag('automation_master', !!on); audit(user && user.id, `Email Automation Master ${on ? 'ON' : 'OFF'}`, `Master automation switched ${on ? 'on' : 'off'} by ${who(user)}`); return getState();
}
function setPaused(on, user) {
  setFlag('automation_paused', !!on); audit(user && user.id, `Email Automation Emergency Pause ${on ? 'ON' : 'OFF'}`, `Emergency pause ${on ? 'activated' : 'released'} by ${who(user)}`); return getState();
}
function setCategory(key, on, user) {
  const c = CATEGORIES.find((x) => x.key === key); if (!c) throw new Error('Unknown category.');
  setFlag(`automation_category_${key}`, !!on); audit(user && user.id, `Email Automation Category ${on ? 'ON' : 'OFF'}`, `Category "${c.label}" ${on ? 'on' : 'off'} by ${who(user)}`); return getState();
}
function setRule(ruleKey, on, user) {
  ensureRules();
  const r = getDb().prepare('SELECT name FROM email_automation_rules WHERE rule_key = ?').get(ruleKey); if (!r) throw new Error('Unknown automation rule.');
  getDb().prepare("UPDATE email_automation_rules SET is_enabled = ?, updated_at = datetime('now') WHERE rule_key = ?").run(on ? 1 : 0, ruleKey);
  audit(user && user.id, `Email Automation Rule ${on ? 'ON' : 'OFF'}`, `Rule "${r.name}" ${on ? 'on' : 'off'} by ${who(user)}`); return getState();
}
function setRuleAlwaysApproval(ruleKey, on, user) {
  ensureRules();
  const r = getDb().prepare('SELECT name FROM email_automation_rules WHERE rule_key = ?').get(ruleKey); if (!r) throw new Error('Unknown automation rule.');
  getDb().prepare("UPDATE email_automation_rules SET always_requires_approval = ?, updated_at = datetime('now') WHERE rule_key = ?").run(on ? 1 : 0, ruleKey);
  audit(user && user.id, 'Email Automation Rule Approval', `Rule "${r.name}": ${on ? 'always needs approval' : 'follows the global mode'} (by ${who(user)})`); return getState();
}
/**
 * Changing the global mode needs an explicit confirmation, and Fully Automatic may only be switched on by an Administrator.
 * It never changes individual rule switches or the mandatory-approval rules.
 */
function setMode(mode, { confirmed = false } = {}, user) {
  if (!MODES[mode]) throw new Error('Unknown automation mode.');
  if (!confirmed) throw Object.assign(new Error('Please confirm the mode change.'), { needsConfirmation: true });
  if (mode === 'auto' && !(user && user.isOwner)) throw new Error('Only an Administrator can switch on Fully Automatic sending.');
  const old = settings.plainGet('automation_mode', 'manual');
  settings.plainSet('automation_mode', mode);
  settings.plainSet('automation_mode_changed_at', new Date().toISOString().replace('T', ' ').slice(0, 19));
  settings.plainSet('automation_mode_changed_by', who(user));
  audit(user && user.id, 'Email Automation Mode Changed', `Mode changed from ${MODES[old] || old} to ${MODES[mode]} by ${who(user)}`); return getState();
}

function history(limit = 30) {
  return getDb().prepare("SELECT a.id, a.action, a.description, a.created_at, u.full_name FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id WHERE a.record_type = 'email_automation' ORDER BY a.id DESC LIMIT ?").all(limit);
}

module.exports = { MODES, CATEGORIES, RULES, ensureRules, getState, decide, isSensitive, setMaster, setPaused, setCategory, setRule, setRuleAlwaysApproval, setMode, history };
