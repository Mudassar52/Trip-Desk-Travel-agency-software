const crypto = require('crypto');
const { UUID } = require('../activity/activityCore');
const { MODULES } = require('../security/modules');
const { AuthError } = require('../services/authService');
const { check } = require('./fileSniff');

class DocumentError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }
const MAX_BYTES = 8 * 1024 * 1024; const MAX_B64 = Math.ceil(MAX_BYTES / 3) * 4 + 8;

/**
 * Documents: bytes go to durable object storage under a random key, metadata to the database.
 * A document belongs to a record (module + record reference) and is allowed exactly as that record is: e.g. a passport scan under "travellers"
 * needs travellers permission. Chat attachments (module "chat", record = conversation id) are allowed only to members of that conversation.
 * Upload is idempotent (same client id), de-duplicated (same bytes on the same record), checked by real content type, and versioned.
 */
function createDocumentService({ store, storage, users, auth, chatConversation = async () => null, now = () => Date.now() }) {
  const iso = () => new Date(now()).toISOString();
  const bad = (m, code = 'VALIDATION', status = 400) => { throw new DocumentError(code, m, status); };
  const audit = (action, actor, detail) => (users.appendAudit ? users.appendAudit({ at: iso(), actor_id: actor, action, entity: 'document', entity_id: detail && detail.id ? String(detail.id) : null, detail }) : null);
  const meta = (d) => ({ id: d.id, groupId: d.groupId, version: d.version, name: d.name, mime: d.mime, size: d.size, sha256: d.sha256, module: d.module, recordRef: d.recordRef, uploadedBy: d.uploadedBy, createdAt: d.createdAt, deleted: !!d.deletedAt });

  /** true/false; for chat the answer is "are you a member", and a stranger is told nothing (callers answer "not found"). */
  async function allowed(p, module, recordRef, action) {
    if (module === 'chat') { const c = UUID.test(String(recordRef)) ? await chatConversation(String(recordRef).toLowerCase()) : null; return !!(c && c.members.some((m) => m.userId === p.userId)); }
    if (!MODULES.includes(module)) return false;
    if (action === 'write') return auth.can(p, module, 'create') || auth.can(p, module, 'edit');
    return auth.can(p, module, action);
  }
  const need = async (p, module, recordRef, action) => { if (!(await allowed(p, module, recordRef, action))) { if (module === 'chat') throw new DocumentError('NOT_FOUND', 'Not found.', 404); throw new AuthError('FORBIDDEN', 'You do not have permission to do that.', 403); } };
  const cleanName = (n) => { const s = String(n || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').trim(); if (!s || s.length > 150) bad('File name is required (up to 150 characters).'); return s; };

  async function upload(p, b) {
    const clientDocId = UUID.test(String(b.clientDocId)) ? String(b.clientDocId).toLowerCase() : bad('clientDocId must be a UUID.');
    const module = String(b.module || ''); if (module !== 'chat' && !MODULES.includes(module)) bad('module is not valid.');
    const recordRef = String(b.recordRef || '').trim(); if (!recordRef || recordRef.length > 120) bad('recordRef is required.');
    await need(p, module, recordRef, 'write'); const name = cleanName(b.name);
    if (typeof b.contentBase64 !== 'string' || !b.contentBase64) bad('contentBase64 is required.');
    if (b.contentBase64.length > MAX_B64) bad('The file is larger than 8 MB.', 'TOO_LARGE', 413); if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b.contentBase64)) bad('contentBase64 is not valid base64.');
    const buf = Buffer.from(b.contentBase64, 'base64'); if (!buf.length) bad('The file is empty.'); if (buf.length > MAX_BYTES) bad('The file is larger than 8 MB.', 'TOO_LARGE', 413);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex'); if (b.sha256 !== undefined && String(b.sha256).toLowerCase() !== sha256) bad('The file was damaged in transit (checksum mismatch). Please try again.', 'CHECKSUM');
    const t = check(name, buf); if(t.kind==='webm' && module!=='chat')bad('Voice notes are for chat only.', 'UNSUPPORTED_TYPE', 415); if (!t.ok) bad(t.reason, 'UNSUPPORTED_TYPE', 415);
    const same = await store.findByClientId(p.userId, clientDocId); if (same) return { document: meta(same), duplicate: true };
    let groupId; let version = 1;
    if (b.replaces) {
      const old = UUID.test(String(b.replaces)) ? await store.get(String(b.replaces).toLowerCase()) : null;
      if (!old || old.deletedAt || old.module !== module || old.recordRef !== recordRef) bad('The document to replace was not found on this record.', 'NOT_FOUND', 404);
      groupId = old.groupId; version = (await store.latestVersion(groupId)) + 1;
    }
    const existing = await store.findByContent(module, recordRef, sha256); if (existing) return { document: meta(existing), duplicate: true };
    const id = crypto.randomUUID(); const key = `${id.slice(0, 2)}/${id.slice(2, 4)}/${id}`;
    await storage.put(key, buf, t.mime);
    let r; try { r = await store.insert({ id, groupId: groupId || id, version, clientDocId, uploadedBy: p.userId, name, mime: t.mime, size: buf.length, sha256, storageKey: key, module, recordRef }); }
    catch (e) { await storage.delete(key).catch(() => {}); if (/version already exists/.test(e.message)) bad('Someone uploaded a newer version at the same time. Reload and try again.', 'VERSION_CONFLICT', 409); throw e; }
    if (r.duplicate) { await storage.delete(key).catch(() => {}); return { document: meta(r.doc), duplicate: true }; }          // lost a race with an identical upload: keep one copy
    await audit('document.uploaded', p.userId, { id, module, recordRef, name, version, size: buf.length });
    return { document: meta(r.doc), duplicate: false };
  }

  async function list(p, { module, recordRef, includeVersions }) {
    const m = String(module || ''); const r = String(recordRef || '').trim(); if (!r || (m !== 'chat' && !MODULES.includes(m))) bad('module and recordRef are required.'); await need(p, m, r, 'view');
    return { documents: (await store.listForRecord(m, r, { includeVersions: includeVersions === true })).map(meta) };
  }
  async function download(p, { id }) {
    const d = UUID.test(String(id)) ? await store.get(String(id).toLowerCase()) : null; if (!d || d.deletedAt) throw new DocumentError('NOT_FOUND', 'Not found.', 404);
    await need(p, d.module, d.recordRef, 'view');
    const buf = await storage.get(d.storageKey);
    if (crypto.createHash('sha256').update(buf).digest('hex') !== d.sha256) { await audit('document.integrity_failure', p.userId, { id: d.id }); throw new DocumentError('INTEGRITY', 'This file failed its integrity check and was not sent.', 500); }
    return { file: { buffer: buf, mime: d.mime, name: d.name } };
  }
  /** For the server's own use (e.g. re-sending a queued email): bytes with the integrity check, no permission check - the caller checked permission when the work was queued. */
  async function readTrusted(id) {
    const d = await store.get(id); if (!d || d.deletedAt) throw new DocumentError('NOT_FOUND', 'Not found.', 404); const buf = await storage.get(d.storageKey);
    if (crypto.createHash('sha256').update(buf).digest('hex') !== d.sha256) throw new DocumentError('INTEGRITY', 'Integrity check failed.', 500); return { name: d.name, mime: d.mime, buffer: buf };
  }
  async function remove(p, { id }) {
    const d = UUID.test(String(id)) ? await store.get(String(id).toLowerCase()) : null; if (!d || d.deletedAt) throw new DocumentError('NOT_FOUND', 'Not found.', 404);
    if (d.module === 'chat') { await need(p, d.module, d.recordRef, 'view'); if (d.uploadedBy !== p.userId && !auth.hasCapability(p, 'manage_chat')) throw new AuthError('FORBIDDEN', 'You do not have permission to do that.', 403); }
    else await need(p, d.module, d.recordRef, 'delete');
    await store.markDeleted(d.id, p.userId); await audit('document.deleted', p.userId, { id: d.id, module: d.module, recordRef: d.recordRef }); return { ok: true };      // the stored bytes are kept (history / audit); only access is removed
  }
  /** Metadata changes (new, new version, deleted) since a revision, for the modules the person may view. Chat attachments are not listed here. */
  async function changes(p, { since = 0 }) {
    const mods = MODULES.filter((m) => auth.can(p, m, 'view')); const s = Number(since); if (!Number.isInteger(s) || s < 0) bad('since must be a whole number.');
    const r = await store.changesSince(s, mods, 200); return { documents: r.documents.map(meta), revision: r.documents.length ? r.documents[r.documents.length - 1].revSeq : s, more: r.more };
  }
  return { upload, list, download, readTrusted, remove, changes, DocumentError, MAX_BYTES };
}
module.exports = { createDocumentService, DocumentError };
