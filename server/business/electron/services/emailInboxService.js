const fs = require('fs');
const { getDb } = require('../../src/database/db');
const settings = require('./emailSettingsService');
const gmail = require('./emailGmailApi');
const imap = require('./emailImapAdapter');
const attachments = require('./emailAttachmentService');
const repo = require('./emailRepository');
const clock = require('./emailClock');
const { sanitizeHtml, htmlToText } = require('./emailValidation');

/**
 * Optional Inbox (Email project). Off by default: sending and every automation work without it. When switched on it reads the SAME mailbox the application
 * sends from - through the Gmail API for "Gmail (OAuth2)" accounts, or IMAP for SMTP accounts - and stores received mail in email_inbox.
 * Read / star / archive / delete are applied on the mail server first, then locally, so the two never disagree. If nothing is connected the screen
 * says so; it never shows made-up mail.
 */
const MAX_PER_SYNC = 50; const FIRST_SYNC_DAYS = 30; const MAX_FILE = 10 * 1024 * 1024;
const audit = (userId, action, desc) => getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)').run(userId || null, action, 'email_inbox', null, desc);
const utc = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

/* --------------------------------------------------------------- config */
function getConfig(id) {
  const read = (key, fallback) => settings.plainGet(key+':'+id, settings.plainGet(key, fallback));
  return {enabled:read('inbox_enabled','0')==='1', imap_host:read('imap_host',''), imap_port:Number(read('imap_port','993'))};
}
function setConfig(p = {}, userId = null) {
  const host = String(p.imap_host == null ? '' : p.imap_host).trim(); const port = Number(p.imap_port || 993);
  if (host && (/\s/.test(host) || host.length > 120)) throw new Error('The incoming mail server name is not valid.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The incoming mail port must be a number between 1 and 65535.');
  const enabled = !!p.enabled;
  if (enabled && !settings.getAccountForSending()) throw new Error('Set up the email account first (Sending Account), then switch the Inbox on.');
  const id = settings.getAccountForSending(p.accountId)?.id;
  if (!id) throw Error('Save an account first.');
  if (getConfig(id).imap_host !== host) throw Error('Change the IMAP host under Sending Account and re-enter your mailbox password.');
  settings.plainSet('inbox_enabled:'+id, enabled ? '1' : '0'); settings.plainSet('imap_host:'+id, host); settings.plainSet('imap_port:'+id, String(port));
  audit(userId, 'Email Inbox Settings Changed', `Inbox ${enabled ? 'on' : 'off'}${host ? `, IMAP ${host}:${port}` : ''}`);
  return connectionInfo(id);
}

/** Which way this account reads mail, and whether it is ready. */
function resolveMode(account) {
  if (!account) return { mode: null, ready: false, reason: 'No email account is set up.' };
  if (account.provider_type === 'gmail_script') {
    if (!account.inbox_password) return {ready:false,reason:'Add a Gmail app password in Sending Account to receive mail.'};
    return {mode:'imap',ready:true,host:'imap.gmail.com',port:993};
  }
  if (account.provider_type === 'gmail_oauth') {
    if (!account.oauth_refresh_token) return { mode: 'gmail_api', ready: false, reason: 'Sign in with Google first (Email Settings > Sending Account).' };
    return { mode: 'gmail_api', ready: true };
  }
  const cfg = getConfig(account.id); const host = cfg.imap_host || imap.deriveHost(account.smtp_host);
  if (!host) return { mode: 'imap', ready: false, reason: 'Enter the incoming mail (IMAP) server in Email Settings > Inbox.' };
  if (!account.password) return { mode: 'imap', ready: false, reason: 'The account password is not available.' };
  return { mode: 'imap', ready: true, host, port: cfg.imap_port };
}

function connectionInfo(id) {
  const account = settings.getAccountForSending(id); const cfg = getConfig(account?.id); const m = resolveMode(account);
  const st = account ? getDb().prepare('SELECT * FROM email_sync_state WHERE account_id = ?').get(account.id) : null;
  const unread = account ? getDb().prepare('SELECT COUNT(*) n FROM email_inbox WHERE account_id = ? AND is_read = 0 AND is_deleted = 0 AND is_archived = 0').get(account.id).n : 0;
  return { accountId:account?.id, accounts:settings.activeAccounts().map(a=>({id:a.id,email:a.sender_email,provider:a.provider_type})), enabled: cfg.enabled, imap_host: cfg.imap_host, imap_port: cfg.imap_port, mode: m.mode, ready: cfg.enabled && m.ready, reason: !cfg.enabled ? 'The Inbox is switched off.' : (m.ready ? '' : m.reason),
    derivedHost: account && account.provider_type !== 'gmail_oauth' ? imap.deriveHost(account.smtp_host) : null, sync: st || { status: 'never', last_sync_at: null, last_ok_at: null, last_error: null, last_count: 0 }, unread };
}

/* ----------------------------------------------------------------- store */
function matchCustomer(email) {
  if (!email) return null;
  const rows = getDb().prepare("SELECT id FROM customers WHERE lower(trim(email)) = ?").all(String(email).trim().toLowerCase());
  return rows.length === 1 ? rows[0].id : null;     // two customers with one address: do not guess
}
function store(accountId, m, files = []) {
  const db = getDb();
  const html = sanitizeHtml(m.body_html || '');
  const info = db.prepare(
    `INSERT OR IGNORE INTO email_inbox (account_id, provider_id, thread_id, from_name, from_email, to_emails, cc_emails, subject, snippet, body_html, body_text, received_at, is_read, is_starred, is_archived, has_attachments, related_customer_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(accountId, m.provider_id, m.thread_id || null, m.from_name || null, m.from_email || null, m.to_emails || null, m.cc_emails || null, (m.subject || '').slice(0, 500), (m.snippet || htmlToText(html) || m.body_text || '').slice(0, 200),
    html, m.body_text || (html ? htmlToText(html) : ''), m.received_at, m.is_read ? 1 : 0, m.is_starred ? 1 : 0, m.is_archived ? 1 : 0, (m.attachments || files).length ? 1 : 0, matchCustomer(m.from_email));
  if (info.changes !== 1) return null;
  const id = Number(info.lastInsertRowid);
  for (const a of m.attachments || []) db.prepare('INSERT INTO email_inbox_attachments (inbox_id, file_name, mime_type, size_bytes, provider_attachment_id, storage_path) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, a.file_name || 'attachment', a.mime_type || null, a.size_bytes || 0, a.provider_attachment_id || null, a.storage_path || null);
  return id;
}

/* ------------------------------------------------------------------ sync */
function classifyError(e) {
  if (e && e.gmailCode) return { status: e.gmailCode === 'NO_INTERNET' ? 'offline' : 'error', message: e.message };
  const c = imap.classify(e); return { status: c.code === 'NO_INTERNET' ? 'offline' : 'error', message: c.message };
}
function saveState(accountId, f) {
  const db = getDb(); db.prepare('INSERT OR IGNORE INTO email_sync_state (account_id) VALUES (?)').run(accountId);
  db.prepare('UPDATE email_sync_state SET last_sync_at = ?, status = ?, last_error = ?, last_count = ?, last_ok_at = COALESCE(?, last_ok_at), imap_uidvalidity = COALESCE(?, imap_uidvalidity), imap_last_uid = COALESCE(?, imap_last_uid) WHERE account_id = ?')
    .run(utc(clock.now()), f.status, f.error || null, f.count || 0, f.ok ? utc(clock.now()) : null, f.uidValidity ?? null, f.lastUid ?? null, accountId);
}

const syncing = new Set();
async function sync({max=MAX_PER_SYNC, accountId}={}) {
  if (accountId == null) {
    const results = [];
    for(const a of settings.activeAccounts()) {
      try { results.push(await sync({max,accountId:a.id})); }
      catch { results.push({error:'Mailbox sync failed.'}); }
    }
    return {added:results.reduce((n,r)=>n+(r.added||0),0),results};
  }
  const account = settings.getAccountForSending(accountId);
  if (syncing.has(account.id)) return { skipped:'already running' };
  if (!getConfig(account.id).enabled) return { skipped:'off' };
  const m = resolveMode(account);
  if (!m.ready) { if (account) saveState(account.id, { status: 'error', error: m.reason }); return { skipped: m.reason }; }
  syncing.add(account.id);
  try {
    const out = m.mode === 'gmail_api' ? await syncGmail(account, max) : await syncImap(account, m, max);
    saveState(account.id, { status: 'ok', ok: true, count: out.added, uidValidity: out.uidValidity, lastUid: out.lastUid });
    return { ok: true, ...out };
  } catch (e) {
    const c = classifyError(e); saveState(account.id, { status: c.status, error: c.message });
    return { ok: false, status: c.status, error: c.message };
  } finally { syncing.delete(account.id); }
}

async function syncGmail(account, max) {
  const db = getDb(); const st = db.prepare('SELECT last_ok_at FROM email_sync_state WHERE account_id = ?').get(account.id);
  const after = st && st.last_ok_at ? Date.parse(`${st.last_ok_at.replace(' ', 'T')}Z`) / 1000 - 3600 : clock.now() / 1000 - FIRST_SYNC_DAYS * 86400;
  const ids = await gmail.listInboxIds(account, { afterEpoch: after, max });
  const have = new Set(db.prepare('SELECT provider_id FROM email_inbox WHERE account_id = ?').all(account.id).map((r) => r.provider_id));
  let added = 0;
  for (const id of ids.filter((x) => !have.has(x))) { const full = await gmail.getFull(account, id); if (store(account.id, gmail.parseMessage(full))) added++; }
  for (const id of ids.filter((x) => have.has(x)).slice(0, 20)) {       // pick up read / star changes made in Gmail itself
    const labels = await gmail.getLabels(account, id);
    db.prepare('UPDATE email_inbox SET is_read = ?, is_starred = ?, is_archived = ? WHERE account_id = ? AND provider_id = ?').run(labels.includes('UNREAD') ? 0 : 1, labels.includes('STARRED') ? 1 : 0, labels.includes('INBOX') ? 0 : 1, account.id, id);
  }
  return { added };
}

async function syncImap(account, m, max) {
  const db = getDb(); const st = db.prepare('SELECT imap_uidvalidity, imap_last_uid FROM email_sync_state WHERE account_id = ?').get(account.id) || {};
  const known = db.prepare("SELECT provider_id FROM email_inbox WHERE account_id = ? AND is_deleted = 0 AND received_at > ? ORDER BY id DESC LIMIT 200").all(account.id, utc(clock.now() - 14 * 86400000))
    .map((r) => Number(String(r.provider_id).replace('imap:', ''))).filter(Boolean);
  const r = await imap.fetchNew({ host: m.host, port: m.port, user: account.username || account.sender_email, pass: account.provider_type==='gmail_script' ? account.inbox_password : account.password }, { lastUid: st.imap_last_uid || 0, uidValidity: st.imap_uidvalidity, max, knownUids: known });
  if (r.reset) db.prepare('DELETE FROM email_inbox WHERE account_id = ?').run(account.id);
  let added = 0; let lastUid = r.reset ? 0 : (st.imap_last_uid || 0);
  for (const x of r.messages) {
    const p = x.parsed; const from = (p.from && p.from.value && p.from.value[0]) || {};
    const rec = { provider_id: `imap:${x.uid}`, thread_id: null, from_name: from.name || '', from_email: String(from.address || '').toLowerCase(), to_emails: p.to ? p.to.text : '', cc_emails: p.cc ? p.cc.text : '', subject: p.subject || '',
      body_html: p.html || '', body_text: p.text || '', received_at: utc((p.date ? new Date(p.date) : new Date(clock.now())).getTime()), is_read: x.flags.includes('\\Seen'), is_starred: x.flags.includes('\\Flagged'), is_archived: false,
      attachments: (p.attachments || []).map((a) => ({ file_name: a.filename || 'attachment', mime_type: a.contentType, size_bytes: a.size || (a.content ? a.content.length : 0), content: a.content })) };
    const files = rec.attachments; rec.attachments = files.map((a) => ({ ...a, content: undefined }));
    const id = store(account.id, rec, files);
    if (id) {
      added++;
      for (const a of files) {
        if (!a.content || a.content.length === 0 || a.content.length > MAX_FILE) continue;
        const stored = attachments.storeInboxFile(id, a.file_name, a.content);
        db.prepare('UPDATE email_inbox_attachments SET storage_path = ? WHERE inbox_id = ? AND file_name = ? AND storage_path IS NULL').run(stored, id, a.file_name);
      }
    }
    lastUid = Math.max(lastUid, x.uid);
  }
  for (const [uid, fl] of Object.entries(r.flags || {})) db.prepare('UPDATE email_inbox SET is_read = ?, is_starred = ? WHERE account_id = ? AND provider_id = ?').run(fl.includes('\\Seen') ? 1 : 0, fl.includes('\\Flagged') ? 1 : 0, account.id, `imap:${uid}`);
  return { added, uidValidity: r.uidValidity, lastUid };
}

/* ------------------------------------------------------------------ views */
function list({ accountId, folder = 'inbox', search = '', customerId = null, page = 1, pageSize = 25 } = {}) {
  const account = settings.getAccountForSending(accountId); if (!account) return { rows: [], total: 0, page: 1, pageSize };
  const w = ['i.account_id = @acc', 'i.is_deleted = 0']; const p = { acc: account.id };
  if (folder === 'inbox') w.push('i.is_archived = 0'); else if (folder === 'unread') w.push('i.is_archived = 0 AND i.is_read = 0'); else if (folder === 'starred') w.push('i.is_starred = 1'); else if (folder === 'archived') w.push('i.is_archived = 1');
  if (customerId) { w.push('i.related_customer_id = @cust'); p.cust = Number(customerId); }
  if (search && String(search).trim()) { w.push('(i.subject LIKE @q OR i.from_email LIKE @q OR i.from_name LIKE @q OR i.snippet LIKE @q)'); p.q = `%${String(search).trim().replace(/[%_]/g, '')}%`; }
  const clause = w.join(' AND '); const size = Math.min(100, Math.max(1, Number(pageSize) || 25)); const pg = Math.max(1, Number(page) || 1);
  const total = getDb().prepare(`SELECT COUNT(*) n FROM email_inbox i WHERE ${clause}`).get(p).n;
  const rows = getDb().prepare(`SELECT i.id, i.from_name, i.from_email, i.subject, i.snippet, i.received_at, i.is_read, i.is_starred, i.is_archived, i.has_attachments, i.related_customer_id, c.full_name AS customer_name
    FROM email_inbox i LEFT JOIN customers c ON c.id = i.related_customer_id WHERE ${clause} ORDER BY i.received_at DESC, i.id DESC LIMIT @limit OFFSET @offset`).all({ ...p, limit: size, offset: (pg - 1) * size });
  return { rows, total, page: pg, pageSize: size };
}

/** Remote images are how senders learn that (and when) a mail was opened; they are blocked until the person asks. */
function blockRemoteImages(html) {
  let blocked = false;
  let out = String(html || '').replace(/(<img\b[^>]*?\s)src\s*=\s*("|')(https?:[^"']*)\2/gi, (m, pre, q, url) => { blocked = true; return `${pre}data-blocked-src=${q}${url}${q}`; });
  out = out.replace(/url\(\s*['"]?https?:[^)]*\)/gi, () => { blocked = true; return 'none'; });
  return { html: out, blocked };
}

function row(id) { const r = getDb().prepare('SELECT * FROM email_inbox WHERE id = ? AND is_deleted = 0').get(id); if (!r) throw new Error('Message not found.'); return r; }
const attachmentsOf = (id) => getDb().prepare('SELECT id, file_name, mime_type, size_bytes FROM email_inbox_attachments WHERE inbox_id = ? ORDER BY id').all(id);

async function get(id, { loadImages = false } = {}) {
  const r = row(id); let note = '';
  if (!r.is_read) { try { await setRead(id, true); r.is_read = 1; } catch (e) { note = `Could not mark it as read on the mail server (${e.message}).`; } }
  const view = loadImages ? { html: r.body_html || '', blocked: false } : blockRemoteImages(r.body_html);
  return { ...r, attachments: attachmentsOf(id), display_html: view.html, remote_images_blocked: view.blocked, text_fallback: r.body_html ? '' : r.body_text, note };
}

/* ---------------------------------------------------------------- actions */
function ctxFor(r) {
  const account = settings.getAccountForSending(r.account_id); const m = resolveMode(account);
  if (m.ready && (r.provider_id.startsWith('imap:') !== (m.mode === 'imap'))) throw Error('This message belongs to a previous mailbox connection.');
  if (!m.ready) throw new Error(m.reason || 'The Inbox is not connected.');
  return { account, m };
}
const imapCfg = (account, m) => ({ host: m.host, port: m.port, user: account.username || account.sender_email, pass: account.provider_type==='gmail_script' ? account.inbox_password : account.password });
const uidOf = (r) => Number(String(r.provider_id).replace('imap:', ''));
const notFoundOk = async (fn) => { try { await fn(); } catch (e) { if (e.gmailCode !== 'NOT_FOUND') throw e; } };

async function setRead(id, read) {
  const r = row(id); const { account, m } = ctxFor(r);
  if (m.mode === 'gmail_api') await notFoundOk(() => gmail.modify(account, r.provider_id, read ? [] : ['UNREAD'], read ? ['UNREAD'] : []));
  else await imap.setFlag(imapCfg(account, m), uidOf(r), '\\Seen', read);
  getDb().prepare('UPDATE email_inbox SET is_read = ? WHERE id = ?').run(read ? 1 : 0, id); return { id, is_read: !!read };
}
async function setStarred(id, on) {
  const r = row(id); const { account, m } = ctxFor(r);
  if (m.mode === 'gmail_api') await notFoundOk(() => gmail.modify(account, r.provider_id, on ? ['STARRED'] : [], on ? [] : ['STARRED']));
  else await imap.setFlag(imapCfg(account, m), uidOf(r), '\\Flagged', on);
  getDb().prepare('UPDATE email_inbox SET is_starred = ? WHERE id = ?').run(on ? 1 : 0, id); return { id, is_starred: !!on };
}
async function archive(id) {
  const r = row(id); const { account, m } = ctxFor(r); let warning = '';
  if (m.mode === 'gmail_api') await notFoundOk(() => gmail.modify(account, r.provider_id, [], ['INBOX']));
  else { try { await imap.moveToArchive(imapCfg(account, m), uidOf(r)); } catch (_) { warning = 'The mail server could not move the message (no archive folder), so it is archived in this application only.'; } }
  getDb().prepare('UPDATE email_inbox SET is_archived = 1 WHERE id = ?').run(id); return { id, warning };
}
async function remove(id) {
  const r = row(id); const { account, m } = ctxFor(r);
  if (m.mode === 'gmail_api') await notFoundOk(() => gmail.trash(account, r.provider_id)); else await imap.remove(imapCfg(account, m), uidOf(r));
  getDb().prepare('UPDATE email_inbox SET is_deleted = 1 WHERE id = ?').run(id); return { id };
}

/* ------------------------------------------------------------ attachments */
async function attachmentBytes(attId) {
  const a = getDb().prepare('SELECT a.*, i.provider_id, i.account_id FROM email_inbox_attachments a JOIN email_inbox i ON i.id = a.inbox_id WHERE a.id = ?').get(attId);
  if (!a) throw new Error('Attachment not found.');
  if (a.storage_path) { if (!attachments.insideStore(a.storage_path) || !fs.existsSync(a.storage_path)) throw new Error('The stored file is missing.'); return { name: a.file_name, buffer: fs.readFileSync(a.storage_path) }; }
  const { account, m } = ctxFor(a);
  if (m.mode !== 'gmail_api' || !a.provider_attachment_id) throw new Error('This attachment is not available.');
  if (a.size_bytes > MAX_FILE) throw new Error('The attachment is larger than 10 MB.');
  const buffer = await gmail.getAttachment(account, a.provider_id, a.provider_attachment_id);
  const stored = attachments.storeInboxFile(a.inbox_id, a.file_name, buffer);           // keep it, so a second download needs no network
  getDb().prepare('UPDATE email_inbox_attachments SET storage_path = ? WHERE id = ?').run(stored, attId);
  return { name: a.file_name, buffer };
}
async function saveAttachment(attId) {
  const { dialog } = require('../../platform'); const { name, buffer } = await attachmentBytes(attId);
  const res = await dialog.showSaveDialog({ title: 'Save attachment', defaultPath: name });
  if (res.canceled || !res.filePath) return { canceled: true };
  fs.writeFileSync(res.filePath, buffer); return { canceled: false, path: res.filePath };
}

/* ------------------------------------------------------------ reply / forward */
const quote = (r) => `<br><br><blockquote style="border-left:3px solid #c9d6e4;margin:0;padding-left:12px;color:#51606f"><p>On ${r.received_at} UTC, ${r.from_name ? `${r.from_name} ` : ''}&lt;${r.from_email || ''}&gt; wrote:</p>${r.body_html || `<pre>${String(r.body_text || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`}</blockquote>`;
function prepareReply(id) {
  const r = row(id);
  return { account_id:r.account_id, to: r.from_email || '', cc: '', bcc: '', subject: /^re:/i.test(r.subject || '') ? r.subject : `Re: ${r.subject || ''}`, body_html: quote(r), category: 'Manual', related_customer_id: r.related_customer_id || null, related_booking_id: null, related_invoice_id: null };
}
/** Forward = a saved draft carrying the original attachments (downloaded now). A file that cannot be fetched is reported, not silently dropped. */
async function prepareForward(id, userId = null) {
  const r = row(id); const account = settings.getAccountForSending(r.account_id);
  const { message } = repo.createMessage({ account_id: account ? account.id : null, from_email: account ? account.sender_email : null, subject: /^fwd?:/i.test(r.subject || '') ? r.subject : `Fwd: ${r.subject || ''}`, body_html: quote(r), body_text: null, category: 'Manual', source: 'manual', status: 'Draft', related_customer_id: r.related_customer_id || null, created_by: userId });
  const failures = [];
  for (const a of attachmentsOf(id)) {
    try { const { name, buffer } = await attachmentBytes(a.id); attachments.addBuffer(message.id, name, buffer); } catch (e) { failures.push(`${a.file_name}: ${e.message}`); }
  }
  return { draftId: message.id, failures };
}

module.exports = { getConfig, setConfig, resolveMode, connectionInfo, sync, list, get, setRead, setStarred, archive, remove, attachmentBytes, saveAttachment, prepareReply, prepareForward, blockRemoteImages, matchCustomer };
