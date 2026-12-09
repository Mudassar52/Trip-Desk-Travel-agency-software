/** PostgreSQL document metadata store (same behaviour as memoryDocumentStore.js). */
const iso = (v) => (v ? new Date(v).toISOString() : null); const num = (v) => (v === null || v === undefined ? v : Number(v));
function createPgDocumentStore(pool) {
  const row = (r) => r && ({ id: r.id, groupId: r.group_id, version: r.version, clientDocId: r.client_doc_id, uploadedBy: r.uploaded_by, name: r.name, mime: r.mime, size: num(r.size), sha256: r.sha256, storageKey: r.storage_key, module: r.module, recordRef: r.record_ref, createdAt: iso(r.created_at), deletedAt: iso(r.deleted_at), deletedBy: r.deleted_by, revSeq: num(r.rev_seq) });
  const q = (t, p) => pool.query(t, p);
  return {
    kind: 'postgres',
    async findByClientId(u, c) { return row((await q('SELECT * FROM documents WHERE uploaded_by = $1 AND client_doc_id = $2', [u, c])).rows[0]) || undefined; },
    async findByContent(m, r, h) { return row((await q('SELECT * FROM documents WHERE module = $1 AND record_ref = $2 AND sha256 = $3 AND deleted_at IS NULL', [m, r, h])).rows[0]) || undefined; },
    async insert(d) {
      const r = await q(`INSERT INTO documents (id, group_id, version, client_doc_id, uploaded_by, name, mime, size, sha256, storage_key, module, record_ref) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT DO NOTHING RETURNING *`, [d.id, d.groupId, d.version, d.clientDocId, d.uploadedBy, d.name, d.mime, d.size, d.sha256, d.storageKey, d.module, d.recordRef]);
      if (r.rowCount) return { doc: row(r.rows[0]), duplicate: null };
      const byClient = await this.findByClientId(d.uploadedBy, d.clientDocId); if (byClient) return { doc: byClient, duplicate: 'client' };
      const byContent = await this.findByContent(d.module, d.recordRef, d.sha256); if (byContent) return { doc: byContent, duplicate: 'content' };
      throw new Error('version already exists');
    },
    async get(id) { return row((await q('SELECT * FROM documents WHERE id = $1', [id])).rows[0]) || undefined; },
    async latestVersion(g) { return num((await q('SELECT coalesce(max(version), 0) AS v FROM documents WHERE group_id = $1', [g])).rows[0].v); },
    async listForRecord(module, recordRef, { includeVersions = false, includeDeleted = false } = {}) {
      const rows = (await q(`SELECT d.* FROM documents d WHERE d.module = $1 AND d.record_ref = $2 ${includeDeleted ? '' : 'AND d.deleted_at IS NULL'}
        ${includeVersions ? '' : 'AND d.version = (SELECT max(x.version) FROM documents x WHERE x.group_id = d.group_id AND x.deleted_at IS NULL)'} ORDER BY d.rev_seq`, [module, recordRef])).rows; return rows.map(row);
    },
    async markDeleted(id, by) { return row((await q("UPDATE documents SET deleted_at = now(), deleted_by = $2, rev_seq = nextval('doc_rev') WHERE id = $1 AND deleted_at IS NULL RETURNING *", [id, by])).rows[0]) || undefined; },
    async changesSince(since, modules, limit = 200) {
      const p = [since, limit + 1]; let w = ''; if (modules) { p.push(modules); w = ' AND module = ANY($3::text[])'; }
      const rows = (await q(`SELECT * FROM documents WHERE rev_seq > $1${w} ORDER BY rev_seq LIMIT $2`, p)).rows.map(row); return { documents: rows.slice(0, limit), more: rows.length > limit };
    }
  };
}
module.exports = { createPgDocumentStore };
