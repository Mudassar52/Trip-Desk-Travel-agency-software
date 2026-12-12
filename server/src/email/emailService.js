const crypto = require('crypto');
const { UUID } = require('../activity/activityCore'); const { AuthError } = require('../services/authService'); const mime = require('./mime'); const { ProviderError } = require('./providers');

class EmailError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }
const MAX_RECIPIENTS = 50; const MAX_ATTACH = 5; const MAX_ATTACH_BYTES = 20 * 1024 * 1024; const MAX_AUTO_RETRIES = 3; const MAX_BODY = 500000; const STATE_TTL_MS = 10 * 60 * 1000;
const RETRYABLE = new Set(['RATE_LIMIT', 'UNAVAILABLE', 'NO_INTERNET']);       // nothing was sent, so trying again is safe
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Central email. Rules that matter:
 *  - secrets (refresh tokens, SMTP passwords) are encrypted at rest, decrypted only for one call, and never returned by any endpoint or written to a log;
 *  - Google/Microsoft sign-in is the server-side authorisation-code flow with PKCE and a single-use, expiring `state` (CSRF protection);
 *  - Gmail sending needs only gmail.send; reading the inbox is a SEPARATE, later permission request (gmail.readonly);
 *  - one atomic claim ('Sending') guards every send attempt, so an email is never sent twice by a double click or two workers;
 *  - a failure BEFORE the message left is retried with backoff; a connection lost DURING the send becomes "Delivery Unknown" and is never retried automatically;
 *  - what a person may do follows the "email" module permission: view = history, create = send, edit = templates, delete = manage accounts and read the agency inbox (Owner / Administrator by default); attachments follow the permission of the document's own record.
 */
function createEmailService({ store, providers, box, users, auth, documents = null, appUrl = '', now = () => Date.now() }) {
  const iso = () => new Date(now()).toISOString();
  const forbid = () => { throw new AuthError('FORBIDDEN', 'You do not have permission to do that.', 403); };
  const bad = (m, code = 'VALIDATION', status = 400) => { throw new EmailError(code, m, status); };
  const can = (p, a) => auth.can(p, 'email', a); const need = (p, a) => { if (!can(p, a)) forbid(); };
  const audit = (action, actor, detail) => (users.appendAudit ? users.appendAudit({ at: iso(), actor_id: actor, action, entity: 'email', entity_id: detail && detail.id ? String(detail.id) : null, detail }) : null);
  const enabled = () => { if (!box) throw new EmailError('NOT_CONFIGURED', 'Email is not set up on this server (EMAIL_ENCRYPTION_KEY is missing).', 503); };
  const pub = (a) => ({ id: a.id, provider: a.provider, label: a.label, email: a.email, senderName: a.senderName, status: a.status, inboxEnabled: a.inboxEnabled, scopes: a.scopes, isDefault: a.isDefault, lastError: a.lastError, lastErrorAt: a.lastErrorAt, createdAt: a.createdAt });
  const pubMsg = (m) => ({ id: m.id, accountId: m.accountId, from: m.fromEmail, to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, category: m.category, status: m.status, retryCount: m.retryCount, nextRetryAt: m.nextRetryAt, errorCode: m.errorCode, errorMessage: m.errorMessage, resendOf: m.resendOfId, relatedCustomer: m.relatedCustomer, relatedBooking: m.relatedBooking, relatedInvoice: m.relatedInvoice, attachments: m.attachments, createdBy: m.createdBy, createdAt: m.createdAt, sentAt: m.sentAt });

  // ---------------------------------------------------------------- accounts and sign-in
  async function overview(p) { need(p, 'view'); return { configured: providers.configured(), encryption: !!box, accounts: (await store.listAccounts()).filter((a) => a.status !== 'disconnected').map(pub) }; }

  async function startOAuth(p, { provider, enableInbox, accountId }) {
    enabled(); need(p, 'delete'); if (provider !== 'gmail' && provider !== 'outlook') bad('provider must be gmail or outlook.');
    if (!providers.configured()[provider]) throw new EmailError('NOT_CONFIGURED', `${provider === 'gmail' ? 'Google' : 'Microsoft'} sign-in is not set up on this server.`, 503);
    let acc = null; if (accountId) { acc = UUID.test(String(accountId)) ? await store.getAccount(String(accountId).toLowerCase()) : null; if (!acc || acc.provider !== provider || acc.status === 'disconnected') bad('Account not found.', 'NOT_FOUND', 404); }
    const state = crypto.randomBytes(32).toString('base64url'); const verifier = providers.newVerifier(); const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const inbox = !!enableInbox || !!(acc && acc.inboxEnabled); if (inbox && provider !== 'gmail') bad('Reading the inbox is available for Gmail only.');
    const scopes = providers.scopesFor(provider, { inbox });
    await store.createState({ id: sha(state), userId: p.userId, provider, accountId: acc ? acc.id : null, verifier, scopes, expiresAt: new Date(now() + STATE_TTL_MS).toISOString() });
    return { authUrl: providers.authUrl(provider, { state, challenge, scopes, loginHint: acc ? acc.email : undefined }) };
  }

  /** The browser comes back here from Google / Microsoft. Public route: the only proof is the one-time state we issued. Returns { ok, message }. */
  async function completeOAuth({ code, state, error }) {
    enabled(); if (typeof state !== 'string' || !state) return { ok: false, message: 'This sign-in link is not valid.' };
    if (!error && (typeof code !== 'string' || !code)) return { ok: false, message: 'No sign-in code was received.' };
    const st = await store.consumeState(sha(state), iso()); if (!st) return { ok: false, message: 'This sign-in link is not valid or has expired. Start again from the application.' };       // wrong, reused or expired state
    if (error) { await audit('email.connect_cancelled', st.userId, { provider: st.provider, error: String(error).slice(0, 60) }); return { ok: false, message: error === 'access_denied' ? 'The sign-in was cancelled.' : 'The provider refused the sign-in.' }; }
    if (typeof code !== 'string' || !code) return { ok: false, message: 'No sign-in code was received.' };
    let r; try { r = await providers.exchangeCode(st.provider, { code, verifier: st.verifier }); } catch (e) { if (e instanceof ProviderError) return { ok: false, message: e.message }; throw e; }
    const S = st.provider === 'gmail' ? providers.GOOGLE.scopes : providers.MS.scopes; const gotSend = r.scopes.some((x) => x.toLowerCase() === S.send.toLowerCase());
    if (!gotSend) return { ok: false, message: 'The permission to send email was not given. Connect again and accept it.' };
    const inbox = r.scopes.some((x) => x.toLowerCase() === S.read.toLowerCase()); const enc = box.encrypt(r.refreshToken);
    let acc = st.accountId ? await store.getAccount(st.accountId) : null;
    if (acc && acc.email.toLowerCase() !== r.email.toLowerCase()) return { ok: false, message: `You signed in as ${r.email}, but this connection is for ${acc.email}.` };
    if (!acc) acc = (await store.listAccounts()).find((a) => a.provider === st.provider && a.email.toLowerCase() === r.email.toLowerCase() && a.status !== 'disconnected') || null;
    if (acc) acc = await store.updateAccount(acc.id, { refreshTokenEnc: enc, status: 'connected', scopes: r.scopes, inboxEnabled: inbox, lastError: null, lastErrorAt: null });
    else { const first = !(await store.listAccounts()).some((a) => a.status === 'connected'); acc = await store.createAccount({ id: crypto.randomUUID(), provider: st.provider, label: r.email, email: r.email, senderName: null, scopes: r.scopes, inboxEnabled: inbox, refreshTokenEnc: enc, connectedBy: st.userId, isDefault: first }); }
    providers.forget(acc.id); await audit('email.connected', st.userId, { id: acc.id, provider: st.provider, email: r.email, inbox }); return { ok: true, message: `${r.email} is connected.`, accountId: acc.id };
  }

  async function disconnect(p, { id }) {
    enabled(); need(p, 'delete'); const a = UUID.test(String(id)) ? await store.getAccount(String(id).toLowerCase()) : null; if (!a || a.status === 'disconnected') bad('Account not found.', 'NOT_FOUND', 404);
    let revoked = false; if (a.refreshTokenEnc) { try { revoked = await providers.revoke(a, box.decrypt(a.refreshTokenEnc)); } catch (_) { /* best effort: we still forget the token below */ } }
    await store.updateAccount(a.id, { status: 'disconnected', refreshTokenEnc: null, inboxEnabled: false, isDefault: false, smtp: null }); await audit('email.disconnected', p.userId, { id: a.id, email: a.email, revoked }); return { ok: true, revoked };
  }
  async function setDefault(p, { id }) { need(p, 'delete'); const a = UUID.test(String(id)) ? await store.getAccount(String(id).toLowerCase()) : null; if (!a || a.status !== 'connected') bad('Account not found.', 'NOT_FOUND', 404);
    for (const x of await store.listAccounts()) if (x.isDefault && x.id !== a.id) await store.updateAccount(x.id, { isDefault: false }); await store.updateAccount(a.id, { isDefault: true }); return { ok: true }; }
  async function addApiAccount(p, b) {
    enabled(); need(p, 'delete');
    if (b.provider !== 'resend' && b.provider !== 'brevo') bad('provider must be resend or brevo.');
    let email; try { email = mime.addr(b.email); } catch (e) { bad(e.message); }
    if (typeof b.apiKey !== 'string' || b.apiKey.trim().length < 10 || b.apiKey.length > 500 || /\s/.test(b.apiKey.trim())) bad('Paste the API key from the mail service.');
    const first = !(await store.listAccounts()).some((x) => x.status === 'connected');
    const a = await store.createAccount({ id: crypto.randomUUID(), provider: b.provider, label: String(b.label || email).slice(0, 80), email, senderName: b.senderName ? String(b.senderName).slice(0, 80) : null, scopes: [], refreshTokenEnc: box.encrypt(b.apiKey.trim()), smtp: null, connectedBy: p.userId, isDefault: first });
    await audit('email.connected', p.userId, { id: a.id, provider: b.provider, email }); return { account: pub(a) };
  }
  async function addSmtp(p, b) {
    enabled(); need(p, 'delete'); if (!providers.configured().smtp) bad('SMTP is switched off on this server (Render Free blocks SMTP ports). Use Gmail or Outlook.', 'SMTP_DISABLED');
    const host = String(b.host || '').trim(); const port = Number(b.port); if (!/^[a-z0-9.-]{3,200}$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) bad('Mail server host and port are required.');
    let email; try { email = mime.addr(b.email); } catch (e) { bad(e.message); } if (typeof b.password !== 'string' || !b.password || b.password.length > 500) bad('Password is required.');
    const smtpLogin = { host, port, secure: b.secure === true, username: String(b.username || email).slice(0, 200), password: b.password };
    if (b.verify !== false) { try { await providers.verifySmtp(smtpLogin); } catch (e) { bad(e.message, 'SMTP_TEST_FAILED'); } }
    const a = await store.createAccount({ id: crypto.randomUUID(), provider: 'smtp', label: String(b.label || email).slice(0, 80), email, senderName: b.senderName ? String(b.senderName).slice(0, 80) : null, scopes: [], refreshTokenEnc: box.encrypt(b.password), smtp: { host, port, secure: b.secure === true, username: String(b.username || email).slice(0, 200) }, connectedBy: p.userId, isDefault: false });
    await audit('email.connected', p.userId, { id: a.id, provider: 'smtp', email }); return { account: pub(a) };
  }

  // ---------------------------------------------------------------- sending
  const list = (v, name, min = 0) => { const a = v === undefined || v === null ? [] : v; if (!Array.isArray(a)) bad(`${name} must be a list.`); const out = a.map((x) => { try { return mime.addr(x); } catch (e) { return bad(e.message); } }); if (out.length < min) bad('At least one recipient is required.'); return out; };

  async function attachmentsFor(p, ids) {
    if (ids === undefined || ids === null || !ids.length) return { files: [], meta: [] }; if (!Array.isArray(ids) || ids.length > MAX_ATTACH) bad(`You can attach up to ${MAX_ATTACH} files.`); if (!documents) bad('Attachments are not available.');
    const files = []; const meta = []; let total = 0;
    for (const id of [...new Set(ids)]) { const r = await documents.download(p, { id }); total += r.file.buffer.length; if (total > MAX_ATTACH_BYTES) bad('Attachments are larger than 20 MB in total.'); files.push({ name: r.file.name, mime: r.file.mime, buffer: r.file.buffer }); meta.push({ id, name: r.file.name, size: r.file.buffer.length }); }
    return { files, meta };
  }
  async function pickAccount(accountId) {
    const all = (await store.listAccounts()).filter((a) => a.status === 'connected');
    if (accountId) { const a = UUID.test(String(accountId)) ? all.find((x) => x.id === String(accountId).toLowerCase()) : null; if (!a) bad('That email account is not connected.', 'NO_ACCOUNT'); return a; }
    const a = all.find((x) => x.isDefault) || all[0];
    if (!a) bad((await store.listAccounts()).some((x) => x.status === 'needs_reauth') ? 'The email account needs to be connected again (its sign-in expired or was revoked). Ask the Owner to reconnect it.' : 'No email account is connected. Ask the Owner to connect Gmail or Outlook.', 'NO_ACCOUNT'); return a;
  }

  async function send(p, b, { resendOfId = null } = {}) {
    enabled(); need(p, 'create'); const clientEmailId = UUID.test(String(b.clientEmailId)) ? String(b.clientEmailId).toLowerCase() : bad('clientEmailId must be a UUID.');
    const to = list(b.to, 'to', 1); const cc = list(b.cc, 'cc'); const bcc = list(b.bcc, 'bcc'); if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) bad(`At most ${MAX_RECIPIENTS} recipients.`);
    const subject = typeof b.subject === 'string' ? b.subject.trim() : ''; if (!subject || subject.length > 250 || /[\r\n]/.test(subject)) bad('Subject is required (one line, up to 250 characters).');
    const html = typeof b.bodyHtml === 'string' ? b.bodyHtml : ''; const text = typeof b.bodyText === 'string' ? b.bodyText : ''; if ((!html && !text) || html.length > MAX_BODY || text.length > MAX_BODY) bad('The message body is required (up to 500,000 characters).');
    const acc = await pickAccount(b.accountId); const att = await attachmentsFor(p, b.attachmentIds); const ref = (v) => (v === undefined || v === null || v === '' ? null : String(v).slice(0, 60));
    const r = await store.insertMessage({ id: crypto.randomUUID(), accountId: acc.id, fromEmail: acc.email, to, cc, bcc, subject, bodyHtml: html || null, bodyText: text || null, category: b.category ? String(b.category).slice(0, 40) : null, source: 'manual', status: 'Queued', resendOfId,
      relatedCustomer: ref(b.relatedCustomer), relatedBooking: ref(b.relatedBooking), relatedInvoice: ref(b.relatedInvoice), attachments: att.meta, clientEmailId, createdBy: p.userId });
    if (r.duplicate) return { message: pubMsg(r.message), duplicate: true };                       // the same request again (offline retry): never a second email
    await store.addLog(r.message.id, 'info', 'queued', `by ${p.fullName || p.userId}`);
    const done = await attempt(r.message.id); return { message: pubMsg(done || r.message), duplicate: false };
  }

  async function fail(m, code, message, { retry = false, status = 'Failed' } = {}) {
    const count = m.retryCount + 1; const auto = retry && count <= MAX_AUTO_RETRIES; const delay = [60, 300, 900][count - 1] || 900;
    const u = await store.updateMessage(m.id, { status, retryCount: count, errorCode: code, errorMessage: message, nextRetryAt: auto ? new Date(now() + delay * 1000).toISOString() : null });
    await store.addLog(m.id, status === 'Failed' ? 'error' : 'warning', status === 'Failed' ? 'failed' : 'delivery_unknown', `${code}: ${message}${auto ? ` (automatic retry ${count} of ${MAX_AUTO_RETRIES} at ${u.nextRetryAt})` : ''}`); return u;
  }
  /** One send attempt. Returns the updated message, or null when another worker already holds it. */
  async function attempt(id) {
    const m = await store.claim(id, ['Queued', 'Failed']); if (!m) return null; await store.addLog(id, 'info', 'attempt', `attempt ${m.retryCount + 1}`);
    const a = await store.getAccount(m.accountId); if (!a || a.status !== 'connected' || !a.refreshTokenEnc) return fail(m, 'AUTH', 'The email account is not connected. Connect it again.');
    let secret; try { secret = box.decrypt(a.refreshTokenEnc); } catch (_) { return fail(m, 'SECRET', 'The stored sign-in could not be read. Connect the account again.'); }
    const files = []; for (const x of m.attachments || []) { try { files.push(await documents.readTrusted(x.id)); } catch (_) { return fail(m, 'ATTACHMENT', `The attachment "${x.name}" is no longer available.`); } }
    try {
      const r = await providers.send(a, secret, { from: { name: a.senderName || '', email: a.email }, to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, html: m.bodyHtml || undefined, text: m.bodyText || undefined, attachments: files, messageId: m.id });
      const u = await store.updateMessage(id, { status: 'Sent', sentAt: iso(), providerMessageId: r.providerMessageId, errorCode: null, errorMessage: null, nextRetryAt: null }); await store.addLog(id, 'info', 'sent', r.providerMessageId || ''); if (a.lastError) await store.updateAccount(a.id, { lastError: null, lastErrorAt: null }); return u;
    } catch (e) {
      if (!(e instanceof ProviderError)) return fail(m, e && e.code === 'VALIDATION' ? 'INVALID' : 'ERROR', e && e.code === 'VALIDATION' ? e.message : 'The email could not be sent.');
      if (e.code === 'SENDING_INTERRUPTED') return fail(m, e.code, e.message, { status: 'Delivery Unknown' });          // may already be delivered: NEVER retried automatically
      if (e.code === 'AUTH') await store.updateAccount(a.id, { status: 'needs_reauth', lastError: e.message, lastErrorAt: iso() });
      return fail(m, e.code, e.message, { retry: RETRYABLE.has(e.code) });
    }
  }
  async function msgFor(p, id) { need(p, 'view'); const m = UUID.test(String(id)) ? await store.getMessage(String(id).toLowerCase()) : null; if (!m) bad('Email not found.', 'NOT_FOUND', 404); return m; }
  async function retry(p, { id }) {
    need(p, 'create'); const m = await msgFor(p, id); if (m.createdBy !== p.userId && !can(p, 'edit')) forbid();
    if (m.status !== 'Failed') bad(m.status === 'Delivery Unknown' ? 'This email may already have been delivered. Check the mailbox, then use Resend if needed.' : 'Only failed emails can be retried.', 'NOT_RETRYABLE');
    if (m.retryCount >= 10) bad('Too many attempts. Use Resend after fixing the problem.', 'NOT_RETRYABLE');
    const done = await attempt(m.id); if (!done) bad('This email is being sent right now.', 'BUSY', 409); return { message: pubMsg(done) };
  }
  async function resend(p, { id, clientEmailId }) {
    need(p, 'create'); const m = await msgFor(p, id); if (m.createdBy !== p.userId && !can(p, 'edit')) forbid(); if (m.status === 'Queued' || m.status === 'Sending') bad('This email is still being sent.', 'BUSY', 409);
    return send(p, { clientEmailId, accountId: m.accountId, to: m.to, cc: m.cc, bcc: m.bcc, subject: m.subject, bodyHtml: m.bodyHtml, bodyText: m.bodyText, category: m.category, attachmentIds: (m.attachments || []).map((x) => x.id), relatedCustomer: m.relatedCustomer, relatedBooking: m.relatedBooking, relatedInvoice: m.relatedInvoice }, { resendOfId: m.id });
  }
  /** Run on a timer: retries failed emails whose time has come, and settles any email stuck in "Sending" (server restarted mid-send) as Delivery Unknown - never re-sent. */
  async function processQueue() {
    let retried = 0; for (const m of await store.dueForRetry(iso(), 20)) { if (await attempt(m.id)) retried += 1; }
    let settled = 0; for (const m of await store.staleSending(new Date(now() - 10 * 60000).toISOString())) { const c = await store.claimStale(m.id, new Date(now() - 10 * 60000).toISOString()); if (c) { await fail(c, 'INTERRUPTED', 'The server stopped while this was being sent; it may or may not have been delivered.', { status: 'Delivery Unknown' }); settled += 1; } }
    return { retried, settled };
  }

  // ---------------------------------------------------------------- history
  async function listMessages(p, f = {}) {
    need(p, 'view'); const q = {}; const dt = (v, n) => { if (v === undefined || v === null || v === '') return undefined; if (!Number.isFinite(Date.parse(v))) bad(`${n} is not a date.`); return new Date(v).toISOString(); };
    q.from = dt(f.from, 'from'); q.to = dt(f.to, 'to'); if (f.status) { if (!['Queued', 'Sending', 'Sent', 'Failed', 'Delivery Unknown'].includes(f.status)) bad('status is not valid.'); q.status = f.status; }
    for (const k of ['relatedCustomer', 'relatedBooking', 'relatedInvoice']) if (f[k]) q[k] = String(f[k]).slice(0, 60); if (f.q) { const t = String(f.q).trim(); if (t.length > 100) bad('Search text is too long.'); q.q = t; }
    if (f.limit) q.limit = Number(f.limit) || 50; if (f.before) q.before = Number(f.before) || undefined; const r = await store.listMessages(q); return { messages: r.messages.map(pubMsg), nextBefore: r.nextBefore };
  }
  async function getMessage(p, { id }) { const m = await msgFor(p, id); return { message: { ...pubMsg(m), bodyHtml: m.bodyHtml, bodyText: m.bodyText }, logs: (await store.listLogs(m.id)).map((l) => ({ level: l.level, event: l.event, detail: l.detail, at: l.createdAt })) }; }

  // ---------------------------------------------------------------- templates
  const tplOut = (t) => ({ id: t.id, name: t.name, category: t.category, subject: t.subject, bodyHtml: t.bodyHtml, isEnabled: t.isEnabled, updatedAt: t.updatedAt });
  async function listTemplates(p) { need(p, 'view'); return { templates: (await store.listTemplates()).map(tplOut) }; }
  async function saveTemplate(p, b) {
    need(p, 'edit'); const name = String(b.name || '').trim(); const category = String(b.category || '').trim(); const subject = String(b.subject || '').trim(); const bodyHtml = String(b.bodyHtml || '');
    if (!name || name.length > 80 || !category || category.length > 40 || !subject || subject.length > 250 || /[\r\n]/.test(subject) || !bodyHtml || bodyHtml.length > 200000) bad('Name, category, one-line subject and body are required.');
    let id = crypto.randomUUID(); if (b.id) { id = UUID.test(String(b.id)) ? String(b.id).toLowerCase() : bad('id is not valid.'); if (!(await store.getTemplate(id))) bad('Template not found.', 'NOT_FOUND', 404); }
    return { template: tplOut(await store.saveTemplate({ id, name, category, subject, bodyHtml, isEnabled: b.isEnabled !== false, createdBy: p.userId })) };
  }
  async function deleteTemplate(p, { id }) { need(p, 'edit'); return { ok: UUID.test(String(id)) ? await store.deleteTemplate(String(id).toLowerCase()) : false }; }
  /** {{name}} placeholders. Values are HTML-escaped in the body (a customer called <script> stays text) and stripped of line breaks in the subject. */
  async function renderTemplate(p, { templateId, vars }) {
    need(p, 'view'); const t = UUID.test(String(templateId)) ? await store.getTemplate(String(templateId).toLowerCase()) : null; if (!t || !t.isEnabled) bad('Template not found.', 'NOT_FOUND', 404);
    const v = vars && typeof vars === 'object' && !Array.isArray(vars) ? vars : {}; if (Object.keys(v).length > 40) bad('Too many variables.');
    const sub = (s, f) => s.replace(/\{\{\s*([a-z0-9_]{1,40})\s*\}\}/gi, (m, k) => (Object.prototype.hasOwnProperty.call(v, k) ? f(String(v[k]).slice(0, 500)) : ''));
    return { subject: sub(t.subject, (x) => x.replace(/[\r\n]+/g, ' ')), bodyHtml: sub(t.bodyHtml, esc) };
  }

  // ---------------------------------------------------------------- inbox (optional, Gmail, needs the separate gmail.readonly permission)
  async function inboxAccount(p, accountId) {
    enabled(); need(p, 'delete'); const a = UUID.test(String(accountId)) ? await store.getAccount(String(accountId).toLowerCase()) : null; if (!a || a.status !== 'connected') bad('Account not found.', 'NOT_FOUND', 404);
    if (!a.inboxEnabled) bad('Reading the inbox is not enabled for this account. Connect it again and choose "enable inbox".', 'INBOX_DISABLED'); return a;
  }
  async function syncInbox(p, { accountId, max }) {
    const a = await inboxAccount(p, accountId); let rows;
    try { rows = await providers.fetchInbox(a, box.decrypt(a.refreshTokenEnc), { max: Number(max) || 25 }); }
    catch (e) { if (!(e instanceof ProviderError)) throw e; if (e.code === 'SCOPE') await store.updateAccount(a.id, { inboxEnabled: false, lastError: e.message, lastErrorAt: iso() }); if (e.code === 'AUTH') await store.updateAccount(a.id, { status: 'needs_reauth', lastError: e.message, lastErrorAt: iso() }); throw new EmailError(e.code, e.message, e.code === 'RATE_LIMIT' ? 429 : 502); }
    return store.upsertInbox(a.id, rows);
  }
  async function listInbox(p, { accountId, limit, before }) { const a = await inboxAccount(p, accountId); return store.listInbox(a.id, { limit: Number(limit) || 50, before: Number(before) || undefined }); }

  return { addApiAccount, overview, startOAuth, completeOAuth, disconnect, setDefault, addSmtp, send, retry, resend, processQueue, listMessages, getMessage, listTemplates, saveTemplate, deleteTemplate, renderTemplate, syncInbox, listInbox, EmailError };
}
module.exports = { createEmailService, EmailError };
