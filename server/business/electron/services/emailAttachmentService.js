const fs = require('fs');
const path = require('path');
const { getDb } = require('../../src/database/db');

/**
 * Email attachments (Email project, Phase 2). Files are COPIED into <userData>/email-attachments/<message id>/ and only ever read from
 * there. The screen never supplies a path to read or send: the file is chosen in a main-process dialog, or comes from the app's own storage.
 */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 10;
// Executable / script types that mail providers block and that must never be sent from an agency mailbox.
const BLOCKED_EXT = new Set(['.exe', '.bat', '.cmd', '.com', '.scr', '.msi', '.js', '.jse', '.vbs', '.vbe', '.ps1', '.jar', '.lnk', '.reg', '.dll', '.hta', '.cpl', '.wsf', '.pif']);
const MIME = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.txt': 'text/plain', '.csv': 'text/csv',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.zip': 'application/zip' };

let baseDirOverride = null;
function _setBaseDirForTests(d) { baseDirOverride = d; }
function baseDir() {
  if (baseDirOverride) return baseDirOverride;
  const { app } = require('../../platform');
  return path.join(app.getPath('userData'), 'email-attachments');
}

/** Keep letters, digits, dots, dashes, underscores, spaces; no path parts; bounded length. */
function safeName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()]/g, '_').replace(/^\.+/, '_').trim();
  return (base || 'file').slice(0, 120);
}

function list(messageId) { return getDb().prepare('SELECT id, message_id, file_name, mime_type, size_bytes, created_at FROM email_attachments WHERE message_id = ? ORDER BY id').all(messageId); }

function add(messageId, sourcePath) {
  const db = getDb();
  const msg = db.prepare('SELECT id, status FROM email_messages WHERE id = ?').get(messageId);
  if (!msg) throw new Error('Email not found.');
  if (msg.status !== 'Draft') throw new Error('Attachments can only be changed on a draft.');
  const src = String(sourcePath || '');
  let st;
  try { st = fs.statSync(src); } catch (_) { throw new Error('That file could not be read.'); }
  if (!st.isFile()) throw new Error('Choose a file, not a folder.');
  const name = safeName(src); const ext = path.extname(name).toLowerCase();
  if (BLOCKED_EXT.has(ext)) throw new Error(`${ext} files cannot be attached (blocked for safety).`);
  if (st.size === 0) throw new Error('That file is empty.');
  if (st.size > MAX_FILE_BYTES) throw new Error('That file is larger than 10 MB.');
  const existing = list(messageId);
  if (existing.length >= MAX_FILES) throw new Error(`You can attach at most ${MAX_FILES} files.`);
  if (existing.reduce((a, r) => a + r.size_bytes, 0) + st.size > MAX_TOTAL_BYTES) throw new Error('The attachments together are larger than 20 MB.');

  const dir = path.join(baseDir(), String(messageId));
  fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, name); let n = 1;
  while (fs.existsSync(target)) target = path.join(dir, `${path.basename(name, ext)}-${n++}${ext}`);
  fs.copyFileSync(src, target);
  const id = db.prepare('INSERT INTO email_attachments (message_id, file_name, mime_type, size_bytes, storage_path) VALUES (?, ?, ?, ?, ?)')
    .run(messageId, path.basename(target), MIME[ext] || 'application/octet-stream', st.size, target).lastInsertRowid;
  return list(messageId).find((r) => r.id === id);
}

/**
 * Stores generated content (a PDF made by the app) as an attachment. `internal` = the engine attaching to a message that is already queued /
 * pending (people can only change attachments on drafts). Same name, size and count rules as a picked file.
 */
function addBuffer(messageId, fileName, buffer, { internal = false } = {}) {
  const db = getDb();
  const msg = db.prepare('SELECT id, status FROM email_messages WHERE id = ?').get(messageId);
  if (!msg) throw new Error('Email not found.');
  if (!internal && msg.status !== 'Draft') throw new Error('Attachments can only be changed on a draft.');
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('The generated file is empty.');
  if (buffer.length > MAX_FILE_BYTES) throw new Error('The generated file is larger than 10 MB.');
  const name = safeName(fileName); const ext = path.extname(name).toLowerCase();
  if (BLOCKED_EXT.has(ext)) throw new Error(`${ext} files cannot be attached (blocked for safety).`);
  const existing = list(messageId);
  if (existing.length >= MAX_FILES) throw new Error(`You can attach at most ${MAX_FILES} files.`);
  if (existing.reduce((a, r) => a + r.size_bytes, 0) + buffer.length > MAX_TOTAL_BYTES) throw new Error('The attachments together are larger than 20 MB.');
  const dir = path.join(baseDir(), String(messageId)); fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, name); let n = 1;
  while (fs.existsSync(target)) target = path.join(dir, `${path.basename(name, ext)}-${n++}${ext}`);
  fs.writeFileSync(target, buffer);
  const id = db.prepare('INSERT INTO email_attachments (message_id, file_name, mime_type, size_bytes, storage_path) VALUES (?, ?, ?, ?, ?)')
    .run(messageId, path.basename(target), MIME[ext] || 'application/octet-stream', buffer.length, target).lastInsertRowid;
  return list(messageId).find((r) => r.id === id);
}

/** Stores a received file under <store>/inbox/<inbox id>/ and returns its path (same name rules; never overwrites). */
function storeInboxFile(inboxId, fileName, buffer) {
  const name = safeName(fileName); const ext = path.extname(name).toLowerCase();
  const dir = path.join(baseDir(), 'inbox', String(inboxId)); fs.mkdirSync(dir, { recursive: true });
  let target = path.join(dir, name); let n = 1;
  while (fs.existsSync(target)) target = path.join(dir, `${path.basename(name, ext)}-${n++}${ext}`);
  fs.writeFileSync(target, buffer);
  return target;
}

/** True only for a path inside this app's attachment folder (guards against a tampered database row). */
function insideStore(p) {
  const root = path.resolve(baseDir()) + path.sep;
  return path.resolve(String(p)).startsWith(root);
}

function remove(attachmentId) {
  const db = getDb();
  const a = db.prepare('SELECT a.*, m.status FROM email_attachments a JOIN email_messages m ON m.id = a.message_id WHERE a.id = ?').get(attachmentId);
  if (!a) throw new Error('Attachment not found.');
  if (a.status !== 'Draft') throw new Error('Attachments can only be changed on a draft.');
  db.prepare('DELETE FROM email_attachments WHERE id = ?').run(attachmentId);
  if (insideStore(a.storage_path)) { try { fs.unlinkSync(a.storage_path); } catch (_) { /* already gone */ } }
  return list(a.message_id);
}

/** For the sender: [{filename, path}] after checking every file still exists inside the store. Throws a plain message otherwise. */
function resolveForSending(messageId) {
  return list(messageId).map((r) => {
    const full = getDb().prepare('SELECT storage_path FROM email_attachments WHERE id = ?').get(r.id).storage_path;
    if (!insideStore(full) || !fs.existsSync(full)) throw Object.assign(new Error(`The attachment "${r.file_name}" is missing. Remove it and attach it again.`), { emailCode: 'EFILE' });
    return { filename: r.file_name, path: full, contentType: r.mime_type || undefined };
  });
}

/** Copies a message's attachment rows + files to another message (used by Resend / Forward). */
function copyAll(fromId, toId) {
  const db = getDb();
  for (const r of db.prepare('SELECT * FROM email_attachments WHERE message_id = ?').all(fromId)) {
    if (!insideStore(r.storage_path) || !fs.existsSync(r.storage_path)) continue;   // a lost file is simply not copied; the person sees it is gone
    const dir = path.join(baseDir(), String(toId)); fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, r.file_name);
    fs.copyFileSync(r.storage_path, target);
    db.prepare('INSERT INTO email_attachments (message_id, file_name, mime_type, size_bytes, storage_path) VALUES (?, ?, ?, ?, ?)').run(toId, r.file_name, r.mime_type, r.size_bytes, target);
  }
}

function removeAllFiles(messageId) {
  try { fs.rmSync(path.join(baseDir(), String(messageId)), { recursive: true, force: true }); } catch (_) { /* ignore */ }
}

/** Opens the Windows file picker (main process) and attaches the chosen files. Per-file problems are returned, not thrown, so one bad file does not lose the rest. */
async function pickAndAdd(messageId) {
  const { dialog } = require('../../platform');
  const res = await dialog.showOpenDialog({ title: 'Attach files', properties: ['openFile', 'multiSelections'] });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return { added: [], errors: [], attachments: list(messageId), canceled: true };
  const added = []; const errors = [];
  for (const f of res.filePaths) { try { added.push(add(messageId, f)); } catch (e) { errors.push(`${require('path').basename(f)}: ${e.message}`); } }
  return { added, errors, attachments: list(messageId), canceled: false };
}

/** "Download attachment": copies a stored attachment to a place the person picks. */
async function saveAs(attachmentId) {
  const { dialog } = require('../../platform');
  const a = getDb().prepare('SELECT * FROM email_attachments WHERE id = ?').get(attachmentId);
  if (!a) throw new Error('Attachment not found.');
  if (!insideStore(a.storage_path) || !fs.existsSync(a.storage_path)) throw new Error('The stored file is missing.');
  const res = await dialog.showSaveDialog({ title: 'Save attachment', defaultPath: a.file_name });
  if (res.canceled || !res.filePath) return { canceled: true };
  fs.copyFileSync(a.storage_path, res.filePath);
  return { canceled: false, path: res.filePath };
}

module.exports = { storeInboxFile, addBuffer, pickAndAdd, saveAs, MAX_FILE_BYTES, MAX_TOTAL_BYTES, MAX_FILES, BLOCKED_EXT, list, add, remove, resolveForSending, copyAll, removeAllFiles, insideStore, _setBaseDirForTests };
