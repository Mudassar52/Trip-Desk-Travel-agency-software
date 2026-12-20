const { UUID } = require('../activity/activityCore');
const { AuthError } = require('../services/authService');
const { hm, lateness } = require('./attendanceCore');

const bad = (message, status = 400) => Object.assign(new AuthError('VALIDATION', message, status));
const forbid = (message) => { throw new AuthError('FORBIDDEN', message, 403); };

function createCorrections({ store, auth, audit, now }) {
  async function requestCorrection(p, b = {}) {
    const reason = String(b.reason || '').trim();
    if (!UUID.test(String(b.id))) throw bad('id must be a UUID.');
    const core=require('./attendanceCore');
    const settings=core.validateSettings((await store.getSettings?.())||{});
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.day)) || !Number.isFinite(Date.parse(b.day)) || new Date(b.day).toISOString().slice(0,10)!==b.day || b.day>core.localDate(now(),settings.utcOffsetMinutes)) throw bad('Choose today or a past date.');
    const direct=b.direct===true, cancelled=b.cancelled===true;
    if ((direct || b.userId && b.userId!==p.userId) && !(direct && p.isOwner && UUID.test(String(b.userId)))) forbid('Only the owner can apply a direct change.');
    if (direct && !UUID.test(String(b.userId))) throw bad('Choose an employee.');
    if (!cancelled && (hm(b.timeIn) === null || hm(b.timeOut) === null || hm(b.timeOut) <= hm(b.timeIn))) throw bad('Time out must be after time in.');
    if (reason.length < 3 || reason.length > 500) throw bad('Write a reason (3 to 500 characters).');
    await store.addCorrection({ id: b.id.toLowerCase(), userId: direct?b.userId:p.userId, actor:p.userId, direct, cancelled, offset:settings.utcOffsetMinutes, userName: p.fullName, day: b.day, timeIn: cancelled?"":b.timeIn, timeOut: cancelled?"":b.timeOut, reason, createdAt: new Date(now()).toISOString() });
    await audit(direct?'attendance.owner_changed':'attendance.correction_requested', p.userId, { id: b.id, day: b.day });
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
    const changed = await store.decideCorrection(found.id, { status, offset:require('./attendanceCore').validateSettings((await store.getSettings?.())||{}).utcOffsetMinutes, decidedBy: p.userId, decidedAt: new Date(now()).toISOString(), note: String(b.note || '').slice(0, 500) });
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
    if(c.cancelled) continue;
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
  const select = `SELECT c.id,c.user_id AS "userId",c.user_name AS "userName",c.day::text AS day,
    c.time_in AS "timeIn",c.time_out AS "timeOut",c.reason,c.status,c.created_at AS "createdAt",
    c.decision_note AS note,c.cancelled,c.prior,c.direct,c.decided_at AS "decidedAt",u.full_name AS reviewer
    FROM attendance_corrections c LEFT JOIN users u ON u.id=c.decided_by`;
  async function transaction(fn) {
    const db=await pool.connect();
    try { await db.query('BEGIN');const result=await fn(db);await db.query('COMMIT');return result; }
    catch(e){await db.query('ROLLBACK');throw e} finally{db.release()}
  }
  async function snapshot(db,c,offset){
    const args=[c.userId,c.day];
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[c.userId+'|'+c.day]);
    const last=(await db.query(`SELECT * FROM attendance_corrections WHERE user_id=$1 AND day=$2
      AND status='approved' AND NOT superseded ORDER BY created_at DESC LIMIT 1`,args)).rows[0];
    const raw=(await db.query('SELECT * FROM staff_marks WHERE user_id=$1 AND day=$2',args)).rows[0];
    const clock=t=>t?new Date(+new Date(t)+(raw?.shift?.utcOffsetMinutes??offset)*60000).toISOString().slice(11,16):null;
    if(c.cancelled && (last?last.cancelled:!raw)) throw bad('No active attendance to cancel.');
    return {timeIn:last?last.time_in:clock(raw?.time_in),timeOut:last?last.time_out:clock(raw?.time_out),
      previous:last?.id||null,raw:raw?{start:raw.time_in,end:raw.time_out,shift:raw.shift}:null};
  }
  async function replace(db,c){
    await db.query(`UPDATE attendance_corrections SET superseded=true WHERE user_id=$1 AND day=$2
      AND status='approved' AND NOT superseded`,[c.userId,c.day]);
  }
  return {
    async addCorrection(c){return transaction(async db=>{
      const prior=await snapshot(db,c,c.offset);
      const args=[c.userId,c.day];
      if((await db.query('SELECT id FROM attendance_corrections WHERE id=$1',[c.id])).rowCount)return;
      if((await db.query("SELECT id FROM attendance_corrections WHERE user_id=$1 AND day=$2 AND status='pending'",args)).rowCount)
        throw bad('Resolve the pending request for this date first.');
      const person=(await db.query('SELECT full_name FROM users WHERE id=$1 AND removed_at IS NULL',[c.userId])).rows[0];
      if(!person)throw bad('Employee unavailable.');
      if(c.direct)await replace(db,c);
      await db.query(`INSERT INTO attendance_corrections(id,user_id,user_name,day,time_in,time_out,reason,created_at,
        cancelled,direct,prior,status,decided_by,decided_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [c.id,c.userId,person.full_name,c.day,c.timeIn,c.timeOut,c.reason,c.createdAt,c.cancelled,c.direct,prior,
          c.direct?'approved':'pending',c.direct?c.actor:null,c.direct?c.createdAt:null]);
    })},
    async getCorrection(id){return (await pool.query(select+' WHERE c.id=$1',[id])).rows[0]||null},
    async listCorrections(uid){return (await pool.query(select+` WHERE ($1::uuid IS NULL OR c.user_id=$1)
      ORDER BY (c.status='pending') DESC,c.created_at DESC`,[uid])).rows},
    async approvedCorrections(uid,from,to){return (await pool.query(select+` WHERE c.status='approved' AND NOT c.superseded
      AND ($1::uuid IS NULL OR c.user_id=$1) AND c.day BETWEEN $2 AND $3 ORDER BY c.created_at DESC`,[uid,from,to])).rows},
    async decideCorrection(id,d){return transaction(async db=>{
      const c=(await db.query(select+" WHERE c.id=$1 AND c.status='pending' FOR UPDATE OF c",[id])).rows[0];
      if(!c)return false;
      let prior=c.prior;
      if(d.status==='approved'){
        prior=await snapshot(db,c,d.offset);
        if(c.prior && !require('node:util').isDeepStrictEqual(c.prior,JSON.parse(JSON.stringify(prior))))
          throw bad('Attendance changed since this request. Reject it and request a fresh correction.');
        await replace(db,c);
      }
      await db.query('UPDATE attendance_corrections SET status=$2,decided_by=$3,decided_at=$4,decision_note=$5,prior=$6 WHERE id=$1',[id,d.status,d.decidedBy,d.decidedAt,d.note,prior]);
      return true;
    })}
  };
}
module.exports = { applyCorrections, createCorrections, memoryCorrections, pgCorrections };
