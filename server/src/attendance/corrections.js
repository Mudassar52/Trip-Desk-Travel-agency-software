const { UUID } = require('../activity/activityCore');
const { AuthError } = require('../services/authService');
const { hm, lateness } = require('./attendanceCore');

const bad = (message, status = 400) => Object.assign(new AuthError('VALIDATION', message, status));
const forbid = (message) => { throw new AuthError('FORBIDDEN', message, 403); };

function createCorrections({ store, auth, audit, now }) {
  async function requestCorrection(p, b = {}) {
    const reason = String(b.reason || '').trim();
    if (!UUID.test(String(b.id))) throw bad('id must be a UUID.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.day)) || !(Date.parse(b.day) <= now() + 86400e3)) throw bad('Choose today or a past date.');
    if (hm(b.timeIn) === null || hm(b.timeOut) === null || hm(b.timeOut) <= hm(b.timeIn)) throw bad('Time out must be after time in.');
    if (reason.length < 3 || reason.length > 500) throw bad('Write a reason (3 to 500 characters).');
    await store.addCorrection({ id: b.id.toLowerCase(), userId: p.userId, userName: p.fullName, day: b.day, timeIn: b.timeIn, timeOut: b.timeOut, reason, createdAt: new Date(now()).toISOString() });
    await audit('attendance.correction_requested', p.userId, { id: b.id, day: b.day });
    return { ok: true };
  }
  async function listCorrections(p) {
    const all = auth.hasCapability(p, 'manage_attendance') || auth.hasCapability(p, 'view_staff_monitoring');
    return { corrections: await store.listCorrections(all ? null : p.userId) };
  }
  async function decideCorrection(p, b = {}) {
    if (!auth.hasCapability(p, 'manage_attendance')) forbid('You do not have permission to do that.');
    if (!UUID.test(String(b.id)) || typeof b.approve !== 'boolean') throw bad('id and approve are required.');
    const found = await store.getCorrection(b.id.toLowerCase());
    if (!found) throw bad('Request not found.', 404);
    if (found.userId === p.userId && !p.isOwner) forbid('You cannot decide your own request.');
    const status = b.approve ? 'approved' : 'rejected';
    const changed = await store.decideCorrection(found.id, { status, decidedBy: p.userId, decidedAt: new Date(now()).toISOString(), note: String(b.note || '').slice(0, 500) });
    if (!changed) throw bad('This request was already decided.', 409);
    await audit('attendance.correction_decided', p.userId, { id: found.id, status });
    return { ok: true, status };
  }
  return { requestCorrection, listCorrections, decideCorrection };
}

/** Report rows with approved times applied. Recorded times are kept beside them; measured active / idle time is never invented. */
function applyCorrections(rows, approved, settings) {
  const key = (userId, day) => `${userId}|${day}`;
  const byKey = new Map(rows.map((r) => [key(r.userId, r.date), r]));
  const done = new Set();
  for (const c of approved) { // newest first: the latest request for a day wins
    const k = key(c.userId, c.day);
    if (done.has(k)) continue;
    done.add(k);
    const dayStart = Date.parse(c.day) - settings.utcOffsetMinutes * 60000;
    const [start, end] = [c.timeIn, c.timeOut].map((t) => dayStart + hm(t) * 60000);
    const old = byKey.get(k) || { date: c.day, userId: c.userId, name: c.userName, firstLogin: null, lastLogout: null, activeMs: 0, idleMs: 0, breakMs: 0, lockedMs: 0, disconnectedMs: 0, sessionMs: 0, completedActivities: null, breakOverMinutes: 0, moduleMs: {} };
    byKey.set(k, { ...old, corrected: true, recorded: { firstLogin: old.firstLogin, lastLogout: old.lastLogout, sessionMs: old.sessionMs },
      firstLogin: new Date(start).toISOString(), lastLogout: new Date(end).toISOString(), sessionMs: end - start, endedWithoutLogout: false,
      ...lateness({ firstLogin: start, lastLogout: end, dayStart, settings, unclosed: false }) });
  }
  return [...byKey.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.date.localeCompare(b.date));
}

function memoryCorrections() {
  const rows = new Map();
  return {
    async addCorrection(c) { if (!rows.has(c.id)) rows.set(c.id, { ...c, status: 'pending' }); },
    async getCorrection(id) { return rows.has(id) ? { ...rows.get(id) } : null; },
    async listCorrections(userId) { return [...rows.values()].filter((r) => !userId || r.userId === userId).reverse().slice(0, 200).map((r) => ({ ...r })); },
    async approvedCorrections(userId, from, to) { return [...rows.values()].filter((r) => r.status === 'approved' && (!userId || r.userId === userId) && r.day >= from && r.day <= to).sort((a, b) => b.createdAt.localeCompare(a.createdAt)); },
    async decideCorrection(id, d) { const r = rows.get(id); if (!r || r.status !== 'pending') return false; Object.assign(r, d); return true; },
  };
}

function pgCorrections(pool) {
  const SELECT = `SELECT id, user_id AS "userId", user_name AS "userName", to_char(day,'YYYY-MM-DD') AS day, time_in AS "timeIn", time_out AS "timeOut", reason, status, created_at AS "createdAt", decision_note AS note FROM attendance_corrections`;
  return {
    async addCorrection(c) { await pool.query('INSERT INTO attendance_corrections (id,user_id,user_name,day,time_in,time_out,reason,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING', [c.id, c.userId, c.userName, c.day, c.timeIn, c.timeOut, c.reason, c.createdAt]); },
    async getCorrection(id) { return (await pool.query(`${SELECT} WHERE id = $1`, [id])).rows[0] || null; },
    async listCorrections(userId) { return (await pool.query(`${SELECT} WHERE ($1::uuid IS NULL OR user_id = $1) ORDER BY created_at DESC LIMIT 200`, [userId])).rows; },
    async approvedCorrections(userId, from, to) { return (await pool.query(`${SELECT} WHERE status = 'approved' AND ($1::uuid IS NULL OR user_id = $1) AND day BETWEEN $2 AND $3 ORDER BY created_at DESC`, [userId, from, to])).rows; },
    async decideCorrection(id, d) { return (await pool.query("UPDATE attendance_corrections SET status=$2, decided_by=$3, decided_at=$4, decision_note=$5 WHERE id=$1 AND status='pending'", [id, d.status, d.decidedBy, d.decidedAt, d.note])).rowCount === 1; },
  };
}
module.exports = { applyCorrections, createCorrections, memoryCorrections, pgCorrections };
