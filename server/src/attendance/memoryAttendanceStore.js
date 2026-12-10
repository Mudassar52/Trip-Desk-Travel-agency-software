/** In-memory attendance store (tests + reference for pgAttendanceStore.js; both run tests/attendanceStoreContract.js). Times are ISO strings. */
function createMemoryAttendanceStore({ now = () => Date.now() } = {}) {
  const events = []; const segments = []; const presence = new Map(); let settings = null;
  const clone = (o) => (o === undefined || o === null ? o : JSON.parse(JSON.stringify(o)));
  const add = (list, rows) => { let inserted = 0; const duplicates = []; for (const r of rows) { if (list.some((x) => x.id === r.id)) { duplicates.push(r.id); continue; } list.push({ ...clone(r), recordedAt: new Date(now()).toISOString() }); inserted += 1; } return { inserted, duplicates }; };
  return {
    kind: 'memory',
    async appendEvents(rows) { return add(events, rows); },
    async appendSegments(rows) { return add(segments, rows); },
    async listEvents({ userId, from, to } = {}) { return events.filter((e) => (!userId || e.userId === userId) && (!from || e.at >= from) && (!to || e.at < to)).sort((a, b) => a.at.localeCompare(b.at)).map(clone); },
    async listSegments({ userId, from, to } = {}) { return segments.filter((g) => (!userId || g.userId === userId) && (!from || g.endAt > from) && (!to || g.startAt < to)).sort((a, b) => a.startAt.localeCompare(b.startAt)).map(clone); },
    async upsertPresence(p) { presence.set(`${p.userId}:${p.deviceId}`, clone(p)); },
    async listPresence() { return [...presence.values()].map(clone); },
    async getSettings() { return clone(settings); },
    async setSettings(data) { settings = clone(data); },
    _tamper(i, patch) { Object.assign(events[i], patch); }
  };
}
const { memoryCorrections } = require('./corrections');
const withCorrections = (...a) => ({ ...createMemoryAttendanceStore(...a), ...memoryCorrections(...a) });
module.exports = { createMemoryAttendanceStore: withCorrections };
