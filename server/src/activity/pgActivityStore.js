/** PostgreSQL activity + notification store (same behaviour as memoryActivityStore.js; both run tests/activityStoreContract.js). Parameterised queries only. */
const iso = (v) => (v ? new Date(v).toISOString() : null);
const num = (v) => (v === null || v === undefined ? v : Number(v));
function createPgActivityStore(pool) {
  const evRow = (r) => ({ seq: num(r.seq), id: r.id, userId: r.user_id, userName: r.user_name, action: r.action, module: r.module, recordRef: r.record_ref, prevValue: r.prev_value, newValue: r.new_value, deviceId: r.device_id, origin: r.origin, success: r.success, syncStatus: r.sync_status, occurredAt: iso(r.occurred_at), recordedAt: iso(r.recorded_at) });
  const noteRow = (r) => ({ seq: num(r.seq), id: r.id, userId: r.user_id, type: r.type, title: r.title, body: r.body, ref: r.ref, dedupeKey: r.dedupe_key, createdAt: iso(r.created_at), readAt: iso(r.read_at) });
  function where(f, params) {
    const w = [];
    const add = (sql, v) => { params.push(v); w.push(sql.replace('?', `$${params.length}`)); };
    if (f.userId) add('user_id = ?', f.userId); if (f.module) add('module = ?', f.module); if (f.action) add('action = ?', f.action);
    if (f.success !== undefined) add('success = ?', f.success); if (f.from) add('occurred_at >= ?', f.from); if (f.to) add('occurred_at < ?', f.to);
    return w;
  }
  return {
    kind: 'postgres',
    async appendEvents(events) {
      const client = await pool.connect(); let inserted = 0; const duplicates = [];
      try {
        await client.query('BEGIN');
        for (const e of events) {
          const r = await client.query(`INSERT INTO activity_log (id, user_id, user_name, action, module, record_ref, prev_value, new_value, device_id, origin, success, occurred_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (id) DO NOTHING RETURNING seq`,
          [e.id, e.userId, e.userName, e.action, e.module, e.recordRef, e.prevValue === null ? null : JSON.stringify(e.prevValue), e.newValue === null ? null : JSON.stringify(e.newValue), e.deviceId || null, e.origin, e.success, e.occurredAt]);
          if (r.rowCount) inserted += 1; else duplicates.push(e.id);
        }
        await client.query('COMMIT');
      } catch (err) { try { await client.query('ROLLBACK'); } catch (_) { /* gone */ } throw err; } finally { client.release(); }
      return { inserted, duplicates };
    },
    async listEvents(f = {}) {
      const limit = Math.min(Math.max(f.limit || 50, 1), 200); const params = []; const w = where(f, params);
      if (f.before) { params.push(f.before); w.push(`seq < $${params.length}`); }
      params.push(limit + 1,f.offset||0);
      const rows = (await pool.query(`SELECT * FROM activity_log ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY seq DESC LIMIT $${params.length-1} OFFSET $${params.length}`, params)).rows.map(evRow);
      const more = rows.length > limit; const page = rows.slice(0, limit); return { events: page, nextBefore: more ? page[page.length - 1].seq : null };
    },
    async summary(f = {}) {
      const params = []; const w = where(f, params); const W = w.length ? 'WHERE ' + w.join(' AND ') : '';
      const [t, u, m, a] = await Promise.all([
        pool.query(`SELECT count(*) AS total, count(*) FILTER (WHERE NOT success) AS failed, count(*) FILTER (WHERE origin = 'offline') AS off FROM activity_log ${W}`, params),
        pool.query(`SELECT user_id, max(user_name) AS user_name, count(*) AS count, count(*) FILTER (WHERE NOT success) AS failed FROM activity_log ${W} GROUP BY user_id ORDER BY count(*) DESC`, params),
        pool.query(`SELECT module, count(*) AS count FROM activity_log ${W} GROUP BY module ORDER BY count(*) DESC, module`, params),
        pool.query(`SELECT action, count(*) AS count FROM activity_log ${W} GROUP BY action ORDER BY count(*) DESC, action`, params)]);
      return { total: num(t.rows[0].total), failed: num(t.rows[0].failed), offlineOrigin: num(t.rows[0].off),
        byUser: u.rows.map((r) => ({ userId: r.user_id, userName: r.user_name, count: num(r.count), failed: num(r.failed) })),
        byModule: m.rows.map((r) => ({ module: r.module, count: num(r.count) })), byAction: a.rows.map((r) => ({ action: r.action, count: num(r.count) })) };
    },
    async pruneBefore(isoTime) { return num((await pool.query('SELECT activity_prune($1) AS n', [isoTime])).rows[0].n); },
    async addNotification(n) {
      const r = await pool.query(`INSERT INTO notifications (id, user_id, type, title, body, ref, dedupe_key, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING seq`,
        [n.id, n.userId, n.type, n.title, n.body || '', n.ref ? JSON.stringify(n.ref) : null, n.dedupeKey || null, n.createdAt]);
      return r.rowCount > 0;
    },
    async listNotifications(userId, { omitChat=false, unreadOnly = false, limit = 50, before } = {}) {
      const l = Math.min(Math.max(limit, 1), 200); const params = [userId]; let w = "user_id = $1"; if(omitChat)w+=" AND type NOT IN ('chat_message','chat_report')";
      if (unreadOnly) w += ' AND read_at IS NULL'; if (before) { params.push(before); w += ` AND seq < $${params.length}`; } params.push(l + 1);
      const rows = (await pool.query(`SELECT * FROM notifications WHERE ${w} ORDER BY seq DESC LIMIT $${params.length}`, params)).rows.map(noteRow);
      const more = rows.length > l; const page = rows.slice(0, l); return { notifications: page, nextBefore: more ? page[page.length - 1].seq : null };
    },
    async unreadCount(userId,omitChat=false) { return num((await pool.query("SELECT count(*) AS c FROM notifications WHERE user_id = $1 AND read_at IS NULL AND (NOT $2::boolean OR type NOT IN ('chat_message','chat_report'))", [userId,omitChat])).rows[0].c); },
    async markRead(userId, ids, at) { if (!ids.length) return 0; return (await pool.query('UPDATE notifications SET read_at = $3 WHERE user_id = $1 AND read_at IS NULL AND id = ANY($2::uuid[])', [userId, ids, at])).rowCount; },
    async markReadWhere(userId, w, at) { return (await pool.query("UPDATE notifications SET read_at = $5 WHERE user_id = $1 AND read_at IS NULL AND type = $2 AND ref->>'module' = $3 AND ref->>'id' = $4", [userId, w.type, w.refModule, w.refId, at])).rowCount; },
    async markAllRead(userId, at) { return (await pool.query('UPDATE notifications SET read_at = $2 WHERE user_id = $1 AND read_at IS NULL', [userId, at])).rowCount; }
  };
}
module.exports = { createPgActivityStore };
