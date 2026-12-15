const fs = require('fs');
const { getDb } = require('../../src/database/db');
const settings = require('./emailSettingsService');
const auto = require('./emailAutomationService');
const clock = require('./emailClock');

/**
 * Email Reports & Logs (Email project, Phase 5). Read-only views of email_messages / email_logs.
 * Delivery is shown as "Delivery Confirmed" ONLY when the stored status says so (it comes from real provider evidence); an accepted mail is just "Sent".
 */
const PRESETS = ['today', 'last7', 'last30', 'custom'];

/** [fromUtc, toUtc) as 'YYYY-MM-DD HH:MM:SS' for a preset or custom local-date range in the configured timezone. */
function resolveRange({ preset = 'last30', from, to } = {}, nowMs = clock.now()) {
  if (!PRESETS.includes(preset)) throw new Error('Unknown date range.');
  const tz = settings.getTimezone(); const today = auto.todayStr(nowMs, tz);
  let a; let b;
  if (preset === 'today') { a = today; b = today; }
  else if (preset === 'last7') { a = auto.addDays(today, -6); b = today; }
  else if (preset === 'last30') { a = auto.addDays(today, -29); b = today; }
  else {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from || '')) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to || ''))) throw new Error('Choose a start and an end date.');
    if (from > to) throw new Error('The start date is after the end date.');
    a = from; b = to;
  }
  const sql = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  return { fromUtc: sql(auto.zonedToUtcMs(a, '00:00', tz)), toUtc: sql(auto.zonedToUtcMs(auto.addDays(b, 1), '00:00', tz)), fromLocal: a, toLocal: b, timezone: tz };
}

function where(f = {}) {
  const r = resolveRange(f); const w = ["m.direction = 'out'", "m.status <> 'Draft'", 'm.created_at >= @fromUtc', 'm.created_at < @toUtc']; const p = { fromUtc: r.fromUtc, toUtc: r.toUtc };
  if (f.category) { w.push('m.category = @category'); p.category = f.category; }
  if (f.status) { w.push('m.status = @status'); p.status = f.status; }
  if (f.source) { w.push('m.source = @source'); p.source = f.source; }
  return { clause: w.join(' AND '), params: p, range: r };
}

function summary(f = {}) {
  const { clause, params, range } = where({ ...f, status: undefined });   // the headline numbers ignore the status filter
  const row = getDb().prepare(
    `SELECT COUNT(*) total,
       SUM(CASE WHEN m.status IN ('Sent','Delivery Confirmed') THEN 1 ELSE 0 END) sent,
       SUM(CASE WHEN m.status = 'Delivery Confirmed' THEN 1 ELSE 0 END) delivery_confirmed,
       SUM(CASE WHEN m.status = 'Failed' THEN 1 ELSE 0 END) failed,
       SUM(CASE WHEN m.status = 'Delivery Unknown' THEN 1 ELSE 0 END) delivery_unknown,
       SUM(CASE WHEN m.status = 'Pending Approval' THEN 1 ELSE 0 END) pending_approval,
       SUM(CASE WHEN m.source = 'automation' THEN 1 ELSE 0 END) automated,
       SUM(CASE WHEN m.source = 'manual' THEN 1 ELSE 0 END) manual
     FROM email_messages m WHERE ${clause}`).get(params);
  const n = (v) => Number(v || 0);
  return { total: n(row.total), sent: n(row.sent), deliveryConfirmed: n(row.delivery_confirmed), failed: n(row.failed), deliveryUnknown: n(row.delivery_unknown),
    pendingApproval: n(row.pending_approval), automated: n(row.automated), manual: n(row.manual), range };
}

const SELECT = `SELECT m.id, m.to_emails, m.subject, m.category, m.automation_rule, m.source, m.ai_generated, m.approval_status, m.status, m.created_at, m.sent_at, m.retry_count,
    m.error_code, m.error_message, c.full_name AS customer_name, b.booking_code
  FROM email_messages m LEFT JOIN customers c ON c.id = m.related_customer_id LEFT JOIN bookings b ON b.id = m.related_booking_id`;

function logs(f = {}) {
  const { clause, params, range } = where(f);
  const total = getDb().prepare(`SELECT COUNT(*) n FROM email_messages m WHERE ${clause}`).get(params).n;
  const size = Math.min(200, Math.max(1, Number(f.pageSize) || 25)); const page = Math.max(1, Number(f.page) || 1);
  const rows = getDb().prepare(`${SELECT} WHERE ${clause} ORDER BY m.id DESC LIMIT @limit OFFSET @offset`).all({ ...params, limit: size, offset: (page - 1) * size });
  return { rows, total, page, pageSize: size, range };
}

/** A spreadsheet treats a cell starting with = + - @ (or a tab/CR) as a formula; prefix those so exported text can never run. */
const cell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const HEADERS = ['Email ID', 'Recipient', 'Subject', 'Category', 'Related Customer', 'Related Booking', 'Automation Rule', 'AI / Manual', 'Approval Status', 'Sending Status', 'Timestamp (UTC)', 'Retry Attempts', 'Error Details'];

function buildCsv(f = {}) {
  const { clause, params, range } = where(f);
  const rows = getDb().prepare(`${SELECT} WHERE ${clause} ORDER BY m.id`).all(params);
  const lines = [HEADERS.map(cell).join(',')];
  for (const m of rows) {
    lines.push([m.id, m.to_emails, m.subject, m.category, m.customer_name, m.booking_code, m.automation_rule,
      m.source === 'automation' ? (m.ai_generated ? 'Automated (AI)' : 'Automated (template)') : m.source === 'test' ? 'Test' : 'Manual',
      m.approval_status, m.status, m.sent_at || m.created_at, m.retry_count, [m.error_code, m.error_message].filter(Boolean).join(': ')].map(cell).join(','));
  }
  return { csv: `\uFEFF${lines.join('\r\n')}\r\n`, count: rows.length, fileName: `email-log-${range.fromLocal}_to_${range.toLocal}.csv` };
}

/** Save dialog (main process) + write. */
async function exportCsv(f = {}) {
  const { dialog } = require('../../platform');
  const out = buildCsv(f);
  const res = await dialog.showSaveDialog({ title: 'Export email log', defaultPath: out.fileName, filters: [{ name: 'CSV', extensions: ['csv'] }] });
  if (res.canceled || !res.filePath) return { saved: false };
  fs.writeFileSync(res.filePath, out.csv, 'utf8');
  return { saved: true, filePath: res.filePath, count: out.count };
}

const categories = () => getDb().prepare("SELECT DISTINCT category FROM email_messages WHERE category IS NOT NULL ORDER BY category").all().map((r) => r.category);

module.exports = { resolveRange, summary, logs, buildCsv, exportCsv, categories, HEADERS };
