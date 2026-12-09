/** In-memory document metadata store (tests + reference for pgDocumentStore.js; both run tests/documentStoreContract.js). */
function createMemoryDocumentStore({ now = () => Date.now() } = {}) {
  const docs = []; let rev = 0; const clone = (o) => (o ? JSON.parse(JSON.stringify(o)) : o); const iso = () => new Date(now()).toISOString();
  return {
    kind: 'memory',
    async findByClientId(uploadedBy, clientDocId) { return clone(docs.find((d) => d.uploadedBy === uploadedBy && d.clientDocId === clientDocId)); },
    async findByContent(module, recordRef, sha256) { return clone(docs.find((d) => d.module === module && d.recordRef === recordRef && d.sha256 === sha256 && !d.deletedAt)); },
    async insert(d) {
      const byClient = docs.find((x) => x.uploadedBy === d.uploadedBy && x.clientDocId === d.clientDocId); if (byClient) return { doc: clone(byClient), duplicate: 'client' };
      const byContent = docs.find((x) => x.module === d.module && x.recordRef === d.recordRef && x.sha256 === d.sha256 && !x.deletedAt); if (byContent) return { doc: clone(byContent), duplicate: 'content' };
      if (docs.some((x) => x.groupId === d.groupId && x.version === d.version)) throw new Error('version already exists');
      rev += 1; const row = { ...clone(d), createdAt: iso(), deletedAt: null, deletedBy: null, revSeq: rev }; docs.push(row); return { doc: clone(row), duplicate: null };
    },
    async get(id) { return clone(docs.find((d) => d.id === id)); },
    async latestVersion(groupId) { return docs.filter((d) => d.groupId === groupId).reduce((n, d) => Math.max(n, d.version), 0); },
    async listForRecord(module, recordRef, { includeVersions = false, includeDeleted = false } = {}) {
      let rows = docs.filter((d) => d.module === module && d.recordRef === recordRef && (includeDeleted || !d.deletedAt));
      if (!includeVersions) rows = rows.filter((d) => d.version === Math.max(...docs.filter((x) => x.groupId === d.groupId && !x.deletedAt).map((x) => x.version)));
      return rows.sort((a, b) => a.revSeq - b.revSeq).map(clone);
    },
    async markDeleted(id, by) { const d = docs.find((x) => x.id === id); if (!d || d.deletedAt) return undefined; d.deletedAt = iso(); d.deletedBy = by; rev += 1; d.revSeq = rev; return clone(d); },
    async changesSince(since, modules, limit = 200) { const rows = docs.filter((d) => d.revSeq > since && (!modules || modules.includes(d.module))).sort((a, b) => a.revSeq - b.revSeq); return { documents: rows.slice(0, limit).map(clone), more: rows.length > limit }; }
  };
}
module.exports = { createMemoryDocumentStore };
