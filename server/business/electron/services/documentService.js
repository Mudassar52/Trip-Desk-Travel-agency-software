const { dialog, shell } = require('../../platform');
const fs = require('fs');
const path = require('path');
const { getDb } = require('../../src/database/db');

const DOCUMENT_TYPES = ['CNIC', 'Passport', 'Visa', 'Flight Ticket', 'Hotel Voucher', 'Payment Receipt', 'Photo', 'B-Form / Birth Certificate', 'Vaccination Certificate', 'Other'];

let storageDir = null;

/**
 * Files are copied into the app's own per-user storage directory (not
 * referenced in place) so the agency's documents survive the source file
 * being moved, renamed, or deleted elsewhere, and so Backup & Restore
 * (Phase 14) can back up one folder and get everything.
 */
function initStorage(userDataPath) {
  storageDir = path.join(userDataPath, 'storage', 'documents');
  fs.mkdirSync(storageDir, { recursive: true });
}

function assertStorageReady() {
  if (!storageDir) throw new Error('Document storage has not been initialized.');
}

// ---- File safety -------------------------------------------------------------------------------------------------------
// File types that run code when the operating system opens them. They are never accepted into document storage and never
// launched from the app (a customer can e-mail anything; "Open" hands the file to the OS shell).
const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.com', '.scr', '.pif', '.bat', '.cmd', '.msi', '.msp', '.mst', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
  '.hta', '.lnk', '.url', '.jar', '.reg', '.dll', '.cpl', '.sys', '.msc', '.gadget', '.appx', '.msix', '.sh', '.command', '.app', '.dmg', '.iso', '.apk'
]);

/** Windows ignores trailing dots/spaces ("evil.exe. " still runs), so judge the name the way the OS will. */
function isBlockedFileName(name) {
  const clean = String(name || '').replace(/[. ]+$/, '');
  return BLOCKED_EXTENSIONS.has(path.extname(clean).toLowerCase());
}

/** A plain file name only: no folders, no drive letters, no characters Windows forbids, no reserved device names. */
function sanitizeFileName(name) {
  let n = String(name == null ? '' : name).split(/[\\/]/).pop();
  n = n.replace(/[\u0000-\u001f<>:"|?*]/g, '').replace(/[. ]+$/, '').trim().slice(0, 200);
  if (!n || n === '.' || n === '..' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) throw new Error('That is not a valid file name.');
  return n;
}

function isInsideStorage(p) {
  if (!p || !storageDir) return false;
  const rel = path.relative(path.resolve(storageDir), path.resolve(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Document rows store an absolute path. After a restore onto another PC / Windows profile (or any change of the user-data
 * folder) that path points nowhere even though the file was restored into the current storage folder. If the stored path is
 * not usable, look for the same file name inside the current storage folder.
 */
function rebaseToStorage(filePath) {
  if (filePath && isInsideStorage(filePath) && fs.existsSync(filePath)) return filePath;
  const base = String(filePath || '').split(/[\\/]/).pop();
  if (base && storageDir) {
    const candidate = path.join(storageDir, base);
    if (fs.existsSync(candidate)) return candidate;
  }
  return filePath;
}

function uniqueDestPath(originalName) {
  const ext = path.extname(originalName);
  const base = path.basename(originalName, ext);
  let candidate = path.join(storageDir, `${base}${ext}`);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(storageDir, `${base} (${counter})${ext}`);
    counter += 1;
  }
  return candidate;
}

/**
 * Who a new document belongs to. A document for a booking's person is filed under the booking, that person, and the booking's
 * customer (the family belongs to the customer, so the customer's own page lists it too). Someone who is not on that booking is refused.
 * Returns { custId, travId }.
 */
function resolveOwner({ customerId, bookingId, travellerId }) {
  const db = getDb();
  let custId = customerId || null;
  const travId = travellerId || null;
  if (bookingId) {
    const b = db.prepare('SELECT id, customer_id FROM bookings WHERE id = ?').get(bookingId);
    if (!b) throw new Error('Booking not found.');
    if (travId) {
      const on = db.prepare('SELECT id FROM booking_travellers WHERE booking_id = ? AND traveller_id = ?').get(bookingId, travId);
      if (!on) throw new Error('That person is not a traveller of this booking.');
    }
    if (travId && !custId) custId = b.customer_id;
  } else if (travId) {
    const t = db.prepare('SELECT customer_id FROM travellers WHERE id = ?').get(travId);
    if (!t) throw new Error('Traveller not found.');
    if (!custId) custId = t.customer_id || null;
  }
  return { custId, travId };
}

/**
 * Opens the native "choose file(s)" dialog, copies each selected file into
 * storage, and creates one document row per file.
 */
async function upload(payload) {
  assertStorageReady();
  validateOwner(payload);
  const result = await dialog.showOpenDialog({
    title: 'Select document(s) to upload',
    properties: ['openFile', 'multiSelections']
  });
  if (result.canceled || result.filePaths.length === 0) return { uploaded: [] };
  return addFiles(payload, result.filePaths);
}

function validateOwner({ customerId, bookingId, travellerId, visaId }) {
  if (!customerId && !bookingId && !travellerId && !visaId) {
    throw new Error('A document must be attached to a customer, a booking, a traveller or a visa application.');
  }
}

/** A visa application's own owner: its customer / traveller / booking fill in whatever the caller left out. */
function resolveVisa(visaId, { customerId, bookingId, travellerId }) {
  if (!visaId) return { customerId, bookingId, travellerId, visaId: null };
  const v = getDb().prepare('SELECT id, customer_id, traveller_id, booking_id FROM visa_applications WHERE id = ?').get(visaId);
  if (!v) throw new Error('Visa application not found.');
  return { customerId: customerId || v.customer_id, travellerId: travellerId || v.traveller_id, bookingId: bookingId || v.booking_id, visaId: v.id };
}

/** Copies the given files into storage and records them (the file dialog is only the way upload() finds them). */
function addFiles(payload, filePaths) {
  assertStorageReady();
  validateOwner(payload);
  const { documentType, notes } = payload;
  require('./validation').assertValidDate(payload.expiryDate,'Expiry date');
  const db = getDb();
  const r = resolveVisa(payload.visaId, payload);
  const bookingId = r.bookingId;
  const { custId, travId } = resolveOwner({ customerId: r.customerId, bookingId, travellerId: r.travellerId });

  const insert = db.prepare(
    `INSERT INTO documents (customer_id, booking_id, traveller_id, visa_id, document_type, file_name, file_path, notes, expiry_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const blocked = filePaths.map((f) => path.basename(f)).filter(isBlockedFileName);
  if (blocked.length) {
    throw new Error(`These files cannot be uploaded because they can run programs on this computer: ${blocked.join(', ')}. Nothing was uploaded.`);
  }

  const uploaded = [];
  for (const sourcePath of filePaths) {
    const originalName = path.basename(sourcePath);
    const destPath = uniqueDestPath(originalName);
    fs.copyFileSync(sourcePath, destPath);
    const insertResult = insert.run(
      custId,
      bookingId || null,
      travId,
      r.visaId,
      documentType || (r.visaId ? 'Visa' : 'Other'),
      originalName,
      destPath,
      notes || null, payload.expiryDate || null
    );
    uploaded.push({ id: insertResult.lastInsertRowid, file_name: originalName });
  }

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, description) VALUES ('Document Uploaded', 'document', ?)`
  ).run(`${uploaded.length} file(s) uploaded`);

  return { uploaded };
}

function list({ customerId = null, bookingId = null, travellerId = null, visaId = null, documentType = null, search = '', page = 1, pageSize = 25 } = {}) {
  const db = getDb();
  const conditions = [];
  const params = {};
  if (customerId) { conditions.push('d.customer_id = @customerId'); params.customerId = customerId; }
  if (bookingId) { conditions.push('d.booking_id = @bookingId'); params.bookingId = bookingId; }
  if (travellerId) { conditions.push('d.traveller_id = @travellerId'); params.travellerId = travellerId; }
  if (visaId) { conditions.push('d.visa_id = @visaId'); params.visaId = visaId; }
  if (documentType && documentType !== 'All') { conditions.push('d.document_type = @documentType'); params.documentType = documentType; }
  if (search && search.trim()) {
    conditions.push('(d.file_name LIKE @q OR d.document_type LIKE @q OR c.full_name LIKE @q OR t.full_name LIKE @q OR b.booking_code LIKE @q)');
    params.q = `%${search.trim()}%`;
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const joins = `LEFT JOIN customers c ON c.id = d.customer_id
       LEFT JOIN travellers t ON t.id = d.traveller_id
       LEFT JOIN bookings b ON b.id = d.booking_id`;
  const total = db.prepare(`SELECT COUNT(*) AS c FROM documents d ${joins} ${where}`).get(params).c;
  const offset = (Math.max(1, page) - 1) * pageSize;
  const rows = db
    .prepare(
      `SELECT d.*, c.full_name AS customer_name, t.full_name AS traveller_name, b.booking_code
       FROM documents d
       ${joins}
       ${where}
       ORDER BY d.uploaded_at DESC
       LIMIT @limit OFFSET @offset`
    )
    .all({ ...params, limit: pageSize, offset });

  return { rows, total, page, pageSize };
}

/**
 * One booking's paperwork, person by person: the lead customer, then each traveller of the family, then anything filed against the
 * booking itself. The lead's list is everything filed under that customer with no traveller (so documents uploaded before the
 * booking existed show too). Each person also reports which document types they have, for the checklist chips.
 */
function byBooking(bookingId) {
  const db = getDb();
  const b = db.prepare(
    `SELECT b.id, b.booking_code, b.booking_type, b.customer_id, b.departure_date, b.number_of_passengers, c.full_name AS customer_name
     FROM bookings b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?`
  ).get(bookingId);
  if (!b) throw new Error('Booking not found.');
  const docs = (where, ...args) => db.prepare(`SELECT d.* FROM documents d WHERE ${where} ORDER BY d.uploaded_at DESC, d.id DESC`).all(...args);
  const person = (key, name, relationship, passport, extra, rows) => ({
    key, name, relationship, passport_number: passport || '', ...extra, documents: rows,
    types: [...new Set(rows.map((r) => r.document_type))]
  });
  const people = [];
  const lead = db.prepare('SELECT passport_number FROM customers WHERE id = ?').get(b.customer_id);
  people.push(person('lead', b.customer_name, 'Lead (booking holder)', lead && lead.passport_number, { is_lead: 1, traveller_id: null },
    docs('d.customer_id = ? AND d.traveller_id IS NULL', b.customer_id)));
  const travellers = require('./bookingMembers').travellersOf(db, bookingId);
  for (const t of travellers) {
    people.push(person(`t${t.id}`, t.full_name, t.relationship || 'Traveller', t.passport_number, { is_lead: 0, traveller_id: t.id }, docs('d.traveller_id = ?', t.id)));
  }
  const general = docs('d.booking_id = ? AND d.customer_id IS NULL AND d.traveller_id IS NULL', bookingId);
  return { booking: b, people, general };
}

function get(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(id);
  if (!row) throw new Error('Document not found.');
  const fixed = rebaseToStorage(row.file_path);
  if (fixed !== row.file_path) {
    try { db.prepare('UPDATE documents SET file_path = ? WHERE id = ?').run(fixed, id); } catch (_) { /* still usable for this call */ }
    row.file_path = fixed;
  }
  return row;
}

/** Opens the file with the OS default application - doubles as preview and view. */
function openFile(id) {
  const doc = get(id);
  if (!isInsideStorage(doc.file_path)) throw new Error('This document is not stored in the application document folder, so it cannot be opened from here.');
  if (!fs.existsSync(doc.file_path)) throw new Error('The file for this document could not be found on disk.');
  if (isBlockedFileName(doc.file_path)) throw new Error('This file type can run programs on this computer, so it is not opened from here. Use "Download" to save a copy instead.');
  shell.openPath(doc.file_path);
  return { success: true };
}

async function downloadAs(id) {
  const doc = get(id);
  if (!isInsideStorage(doc.file_path)) throw new Error('This document is not stored in the application document folder, so it cannot be copied from here.');
  if (!fs.existsSync(doc.file_path)) throw new Error('The file for this document could not be found on disk.');
  const result = await dialog.showSaveDialog({ title: 'Save Document As', defaultPath: doc.file_name });
  if (result.canceled || !result.filePath) return { saved: false };
  fs.copyFileSync(doc.file_path, result.filePath);
  return { saved: true, filePath: result.filePath };
}

function rename(id, newName) {
  if (!newName || !newName.trim()) throw new Error('File name cannot be empty.');
  const db = getDb();
  const doc = get(id);

  if (!isInsideStorage(doc.file_path)) throw new Error('This document is not stored in the application document folder, so it cannot be renamed.');
  const oldExt = path.extname(doc.file_path);
  const cleanName = sanitizeFileName(newName);          // a name only - never a path (blocks "..\\..\\x")
  const newExt = path.extname(cleanName);
  const finalName = newExt ? cleanName : `${cleanName}${oldExt}`;
  if (isBlockedFileName(finalName)) throw new Error('A document cannot be renamed to a program or script file type.');
  const newPath = path.join(storageDir, finalName);
  if (!isInsideStorage(newPath)) throw new Error('That is not a valid file name.');

  if (newPath !== doc.file_path && fs.existsSync(newPath)) {
    throw new Error('A file with that name already exists in storage.');
  }
  fs.renameSync(doc.file_path, newPath);
  db.prepare('UPDATE documents SET file_name = ?, file_path = ? WHERE id = ?').run(finalName, newPath, id);
  return { success: true };
}

function remove(id) {
  const db = getDb();
  const doc = get(id);
  // Only ever delete a file that lives in document storage: a row whose path points elsewhere (an old or tampered database)
  // loses its record but never takes an arbitrary file on the disk with it.
  if (isInsideStorage(doc.file_path) && fs.existsSync(doc.file_path)) fs.unlinkSync(doc.file_path);
  db.prepare('DELETE FROM documents WHERE id = ?').run(id);
  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Record Deleted', 'document', ?, ?)`
  ).run(id, `Document "${doc.file_name}" deleted`);
  return { success: true };
}

module.exports = {
  byBooking, resolveOwner, DOCUMENT_TYPES, initStorage, upload, addFiles, list, get, openFile, downloadAs, rename, remove,
  isBlockedFileName, sanitizeFileName, isInsideStorage };
