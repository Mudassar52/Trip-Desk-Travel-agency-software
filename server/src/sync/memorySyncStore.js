/** In-memory sync store (tests + reference for the PostgreSQL store). transaction() works on a copy and swaps it in only if the callback succeeds. */
function createMemorySyncStore() {
  let state = { rows: new Map(), changes: [], done: new Map(), seq: 0 };
  const copy = (s) => ({ rows: new Map([...s.rows].map(([k, v]) => [k, { ...v }])), changes: [...s.changes], done: new Map(s.done), seq: s.seq });
  let queue = Promise.resolve();
  const key = (t, id) => `${t}:${id}`;
  const view = (s) => ({
    async getRow(t, id) { const r = s.rows.get(key(t, id)); return r ? { ...r, cols: { ...r.cols }, fk: { ...r.fk } } : null; },
    async putRow(t, id, row) { s.rows.set(key(t, id), { ...row }); },
    async fieldsSince(t, id, rev) { return s.changes.filter((c) => c.tbl === t && c.sync_id === id && c.rev > rev).map((c) => c.fields || []); },
    async appendChange(c) { s.seq += 1; s.changes.push({ ...c, seq: s.seq, at: new Date().toISOString() }); return s.seq; },
    async getDone(id) { return s.done.get(id) || null; },
    async setDone(id, r) { s.done.set(id, r); }
  });
  return {
    kind: 'memory',
    // One transaction at a time (like PostgreSQL's advisory lock), otherwise two overlapping ones would overwrite each other's copy.
    transaction(fn) {
      const run = async () => { const work = copy(state); const out = await fn(view(work)); state = work; return out; };
      const result = queue.then(run, run);
      queue = result.catch(() => {});
      return result;
    },
    async listChanges(since, limit, tables = null) { return state.changes.filter((c) => c.seq > since && (!tables || tables.includes(c.tbl))).slice(0, limit).map((c) => ({ ...c })); },
    async maxSeq() { return state.seq; },
    async getRow(t, id) { return view(state).getRow(t, id); },
    async listRows(t) { return [...state.rows].filter(([k, r]) => k.startsWith(`${t}:`) && !r.deleted).map(([k, r]) => ({ sync_id: k.slice(t.length + 1), rev: r.rev, cols: { ...r.cols }, fk: { ...r.fk } })); },
    async countRows(t) { return [...state.rows].filter(([k, r]) => k.startsWith(`${t}:`) && !r.deleted).length; },
    _rows() { return state.rows; }
  };
}
module.exports = { createMemorySyncStore };
