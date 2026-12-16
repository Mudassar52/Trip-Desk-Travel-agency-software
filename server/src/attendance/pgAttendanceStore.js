/** PostgreSQL attendance store (same behaviour as memoryAttendanceStore.js). Parameterised queries only. */
const iso = (v) => (v ? new Date(v).toISOString() : null);
function createPgAttendanceStore(pool) {
  async function insertAll(sql, rows, params) {
    const client = await pool.connect(); let inserted = 0; const duplicates = [];
    try {
      await client.query('BEGIN');
      for (const r of rows) { const x = await client.query(sql, params(r)); if (x.rowCount) inserted += 1; else duplicates.push(r.id); }
      await client.query('COMMIT');
    } catch (e) { try { await client.query('ROLLBACK'); } catch (_) { /* gone */ } throw e; } finally { client.release(); }
    return { inserted, duplicates };
  }
  const evRow = (r) => ({ id: r.id, userId: r.user_id, deviceId: r.device_id, type: r.type, at: iso(r.at), recordedAt: iso(r.recorded_at) });
  const sgRow = (r) => ({ id: r.id, userId: r.user_id, deviceId: r.device_id, state: r.state, module: r.module, startAt: iso(r.start_at), endAt: iso(r.end_at), recordedAt: iso(r.recorded_at) });
  return {
    kind: 'postgres',
    appendEvents: (rows) => insertAll('INSERT INTO attendance_events (id, user_id, device_id, type, at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING', rows, (e) => [e.id, e.userId, e.deviceId || null, e.type, e.at]),
    appendSegments: (rows) => insertAll('INSERT INTO work_segments (id, user_id, device_id, state, module, start_at, end_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING', rows, (g) => [g.id, g.userId, g.deviceId || null, g.state, g.module || null, g.startAt, g.endAt]),
    async listEvents({ userId, from, to } = {}) {
      const p = []; const w = []; const a = (sql, v) => { p.push(v); w.push(sql.replace('?', `$${p.length}`)); };
      if (userId) a('user_id = ?', userId); if (from) a('at >= ?', from); if (to) a('at < ?', to);
      return (await pool.query(`SELECT * FROM attendance_events ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY at, seq`, p)).rows.map(evRow);
    },
    async listSegments({ userId, from, to } = {}) {
      const p = []; const w = []; const a = (sql, v) => { p.push(v); w.push(sql.replace('?', `$${p.length}`)); };
      if (userId) a('user_id = ?', userId); if (from) a('end_at > ?', from); if (to) a('start_at < ?', to);
      return (await pool.query(`SELECT * FROM work_segments ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY start_at, seq`, p)).rows.map(sgRow);
    },
    async upsertPresence(p) {
      await pool.query(`INSERT INTO presence (user_id, device_id, state, module, last_input_at, last_heartbeat_at, app_visible, last_sync_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (user_id, device_id) DO UPDATE SET state = $3, module = $4, last_input_at = $5, last_heartbeat_at = $6, app_visible = $7, last_sync_at = $8`,
      [p.userId, p.deviceId, p.state, p.module || null, p.lastInputAt || null, p.lastHeartbeatAt, p.appVisible === undefined ? null : p.appVisible, p.lastSyncAt || null]);
    },
    async listPresence() { return (await pool.query('SELECT * FROM presence')).rows.map((r) => ({ userId: r.user_id, deviceId: r.device_id, state: r.state, module: r.module, lastInputAt: iso(r.last_input_at), lastHeartbeatAt: iso(r.last_heartbeat_at), appVisible: r.app_visible, lastSyncAt: iso(r.last_sync_at) })); },
    async getSettings() { const r = (await pool.query('SELECT data FROM attendance_settings WHERE id = 1')).rows[0]; return r ? r.data : null; },
    async setSettings(data) { await pool.query('INSERT INTO attendance_settings (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1', [JSON.stringify(data)]); }
  };
}
const { pgCorrections } = require('./corrections');
const withCorrections = (...a) => ({ ...createPgAttendanceStore(...a), ...pgCorrections(...a) });
module.exports = { createPgAttendanceStore: withCorrections };
