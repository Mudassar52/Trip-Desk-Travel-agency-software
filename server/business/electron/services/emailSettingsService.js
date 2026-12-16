const { getDb } = require('../../src/database/db');
const settingsService = require('./settingsService');
const secrets = require('./emailSecrets');
const { isValidEmail, isValidTimezone, safeHeader } = require('./emailValidation');

/**
 * Email settings (Email project, Phase 1): the sending account, the company identity used in emails, and the timezone.
 * The renderer only ever receives "has_password / has_oauth_secret" flags, never a secret value.
 */
const DEFAULT_TIMEZONE = 'Asia/Karachi';
const ENCRYPTIONS = ['ssl', 'starttls', 'none'];
const PROVIDERS = ['smtp', 'gmail_oauth', 'gmail_script'];
const COMPANY_KEYS = ['company_name', 'company_address', 'company_phone', 'company_website', 'company_email', 'email_signature', 'email_footer'];
// What a company identity field falls back to while the person has not typed an email-specific value: the agency details already in Settings.
const COMPANY_FALLBACK = { company_name: 'agency_name', company_address: 'agency_address', company_phone: 'agency_phone', company_website: 'agency_website', company_email: 'agency_email' };

const secretName = (accountId, kind) => `secret:account:${accountId}:${kind}`;

function plainGet(key, fallback = '') {
  const r = getDb().prepare('SELECT value FROM email_settings WHERE key = ? AND is_secret = 0').get(key);
  return r && r.value != null ? r.value : fallback;
}
function plainSet(key, value) {
  getDb().prepare(
    `INSERT INTO email_settings (key, value, is_secret, updated_at) VALUES (?, ?, 0, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(key, String(value == null ? '' : value));
}
function audit(userId, action, recordType, recordId, description) {
  getDb().prepare('INSERT INTO audit_logs (user_id, action, record_type, record_id, description) VALUES (?, ?, ?, ?, ?)')
    .run(userId || null, action, recordType, recordId || null, description);
}

function activeAccounts() {
  return getDb().prepare('SELECT * FROM email_accounts WHERE is_active=1 ORDER BY is_default DESC, id').all();
}
function getAccountRow(id) {
  if (id != null) {
    const row = getDb().prepare('SELECT * FROM email_accounts WHERE id=? AND is_active=1').get(Number(id));
    if (!row) throw Error('Mailbox not found.');
    return row;
  }
  return getDb().prepare('SELECT * FROM email_accounts WHERE is_default = 1 AND is_active = 1 ORDER BY id LIMIT 1').get()
    || getDb().prepare('SELECT * FROM email_accounts ORDER BY id LIMIT 1').get() || null;
}

/** Account for the renderer: no secrets, just whether each one is stored. */
function publicAccount(row) {
  if (!row) return null;
  return {
    id: row.id, label: row.label, provider_type: row.provider_type, sender_name: row.sender_name || '', sender_email: row.sender_email,
    reply_to: row.reply_to || '', smtp_host: row.smtp_host || '', smtp_port: row.smtp_port || null, encryption: row.encryption,
    username: row.username || '', oauth_client_id: row.oauth_client_id || '',
    receive: plainGet('inbox_enabled:'+row.id, plainGet('inbox_enabled','0'))==='1',
    imap_host: plainGet('imap_host:'+row.id, plainGet('imap_host','')),
    imap_port: Number(plainGet('imap_port:'+row.id, plainGet('imap_port','993'))),
    has_imap: secrets.has(secretName(row.id,'imap')),
    has_password: secrets.has(secretName(row.id, 'password')),
    has_oauth_secret: secrets.has(secretName(row.id, 'oauth_client_secret')),
    has_oauth_refresh_token: secrets.has(secretName(row.id, 'oauth_refresh_token')),
    last_test_at: row.last_test_at, last_test_ok: row.last_test_ok == null ? null : !!row.last_test_ok, last_test_error: row.last_test_error || ''
  };
}

function getTimezone() {
  const tz = plainGet('timezone', DEFAULT_TIMEZONE);
  return isValidTimezone(tz) ? tz : DEFAULT_TIMEZONE;
}

/** Company identity as it will appear in emails: the email-specific value if typed, otherwise the agency details from Settings. */
function getCompanyIdentity() {
  const out = {};
  for (const k of COMPANY_KEYS) {
    const own = plainGet(k, '');
    out[k] = own !== '' ? own : (COMPANY_FALLBACK[k] ? settingsService.get(COMPANY_FALLBACK[k], '') : '');
  }
  out.company_logo_is_agency_logo = !!settingsService.get('logo', '');   // the logo itself stays in Settings; emails embed it from there
  return out;
}

function getSettings() {
  return {
    account: publicAccount(getAccountRow()), accounts: activeAccounts().map(publicAccount),
    company: getCompanyIdentity(),
    timezone: getTimezone(),
    secureStorageAvailable: secrets.available()
  };
}

/** The account WITH its secrets, for the provider service in the main process only. Never return this over IPC. */
function getAccountForSending(id) {
  const row = getAccountRow(id);
  if (!row) return null;
  return {
    ...row,
    inbox_password: secrets.get(secretName(row.id,'imap')),
    password: secrets.get(secretName(row.id, 'password')),
    oauth_client_secret: secrets.get(secretName(row.id, 'oauth_client_secret')),
    oauth_refresh_token: secrets.get(secretName(row.id, 'oauth_refresh_token'))
  };
}

/**
 * Creates or updates a sending account. A secret field left blank KEEPS the stored secret; a new value replaces it.
 * Validation happens before anything is written, so a rejected save changes nothing.
 */
function saveAccount(payload = {}, userId = null) {
  const p = payload || {};
  const provider = String(p.provider_type || 'smtp');
  if (!PROVIDERS.includes(provider)) throw new Error('Unknown email provider type.');
  const senderEmail = String(p.sender_email || '').trim();
  if (!isValidEmail(senderEmail)) throw new Error('Enter a valid sender email address.');
  const replyTo = String(p.reply_to || '').trim();
  if (replyTo && !isValidEmail(replyTo)) throw new Error('The Reply-To email address is not valid.');
  const senderName = safeHeader(p.sender_name, 'Sender name');
  const encryption = String(p.encryption || 'ssl');
  if (!ENCRYPTIONS.includes(encryption)) throw new Error('Encryption must be SSL/TLS, STARTTLS or None.');

  let host = String(p.smtp_host || '').trim(); let port = Number(p.smtp_port);
  let username = String(p.username || '').trim();
  const clientId = String(p.oauth_client_id || '').trim();
  const newPassword = String(p.password || '');
  const newClientSecret = String(p.oauth_client_secret || '');
  const newRefresh = String(p.oauth_refresh_token || '');

  if (provider === 'smtp') {
    if (!host || /\s/.test(host)) throw new Error('Enter the SMTP host (for example smtp.gmail.com).');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The SMTP port must be a number between 1 and 65535.');
    if (!username) username = senderEmail;
  } else if (provider === 'gmail_script') {
    // Gmail through the person's own Google Apps Script web app (HTTPS, port 443). The web app address is kept in smtp_host, the secret code is the stored password.
    if (!/^https:\/\/script\.google\.com\/[^\s]+\/exec$/i.test(host)) throw new Error('Paste the Web app URL from Google Apps Script (it starts with https://script.google.com/ and ends with /exec).');
    port = 443;
    if (!username) username = senderEmail;
  } else {
    host = 'smtp.gmail.com'; port = 465;
    if (!username) username = senderEmail;
    if (!clientId) throw new Error('Enter the Google OAuth client ID.');
  }

  const db = getDb();
  const existing = p.id ? getAccountRow(p.id) : null;
  if (existing && existing.sender_email.toLowerCase() !== senderEmail.toLowerCase()) throw Error('Use Add account for a different email address.');
  const changed = existing && (provider !== existing.provider_type || host !== existing.smtp_host ||
    username !== existing.username || clientId !== (existing.oauth_client_id || ''));
  const incoming = String(p.imap_host || '').trim();
  const incomingPort = Number(p.imap_port || 993);
  if (/\s/.test(incoming) || incoming.length > 120 || !Number.isInteger(incomingPort) || incomingPort<1 || incomingPort>65535) throw Error('Check the incoming server and port.');
  if (provider === 'gmail_script' && p.receive && !p.inbox_password && !(existing && secrets.has(secretName(existing.id,'imap')))) throw Error('Enter a Gmail app password to receive messages.');
  // Refuse BEFORE writing if a secret has to be stored but this computer cannot protect it.
  const needsSecret = !!(newPassword || newClientSecret || newRefresh || p.inbox_password);
  if (needsSecret && !secrets.available()) {
    throw new Error('Server credentials are locked. Restore EMAIL_ENCRYPTION_KEY or check EMAIL_KEY_FILE permissions and restart the server.');
  }
  // The account must end up with its credentials: either typed now or already stored (a blank field keeps the stored one).
  const stored = (kind) => !!(existing && !changed && secrets.has(secretName(existing.id, kind)));
  if (provider === 'smtp' && !newPassword && !stored('password')) throw new Error('Enter the SMTP password (or app password).');
  if (provider === 'gmail_script' && !newPassword && !stored('password')) throw new Error('Enter the secret code (the same one written in the Apps Script).');
  if (provider === 'gmail_oauth' && !(newClientSecret || stored('oauth_client_secret'))) throw new Error('Enter the OAuth client secret.');
  if (provider === 'gmail_oauth' && !(newRefresh || stored('oauth_refresh_token'))) throw Error('Enter a Google refresh token with Gmail access.');
  if (provider === 'smtp' && p.receive && !incoming && !require('./emailImapAdapter').deriveHost(host)) throw Error('Enter the IMAP host for this mailbox.');
  if (existing && provider === 'smtp' && !newPassword && p.receive != null && publicAccount(existing).imap_host !== incoming) throw Error('Re-enter the mailbox password when changing the incoming host.');

  let id;
  db.transaction(() => {
    db.prepare('LOCK TABLE email_accounts IN SHARE ROW EXCLUSIVE MODE').run();
    if (db.prepare('SELECT id FROM email_accounts WHERE lower(sender_email)=lower(?) AND id<>?').get(senderEmail, existing?.id || 0)) throw Error('This address already exists. Select it to edit.');
    const first = !getAccountRow();
    if (existing) {
      id = existing.id;
      db.prepare(
        `UPDATE email_accounts SET provider_type=?, sender_name=?, sender_email=?, reply_to=?, smtp_host=?, smtp_port=?, encryption=?, username=?,
           oauth_client_id=?, last_test_at=NULL, last_test_ok=NULL, last_test_error=NULL, updated_at=datetime('now') WHERE id=?`
      ).run(provider, senderName, senderEmail, replyTo || null, host, port, encryption, username, clientId || null, id);
    } else {
      id = db.prepare(
        `INSERT INTO email_accounts (provider_type, sender_name, sender_email, reply_to, smtp_host, smtp_port, encryption, username, oauth_client_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(provider, senderName, senderEmail, replyTo || null, host, port, encryption, username, clientId || null).lastInsertRowid;
    }
    if (first || p.makeDefault) db.prepare('UPDATE email_accounts SET is_default=CASE WHEN id=? THEN 1 ELSE 0 END').run(id);
    else if (!existing) db.prepare('UPDATE email_accounts SET is_default=0 WHERE id=?').run(id);
    if (changed) for (const kind of ['password','oauth_client_secret','oauth_refresh_token']) secrets.clear(secretName(id, kind));
    if (!existing || p.receive != null) {
      plainSet('inbox_enabled:'+id, p.receive === false ? '0' : '1');
      plainSet('imap_host:'+id, incoming);
      plainSet('imap_port:'+id, incomingPort);
    }
    if (provider === 'gmail_script' && p.inbox_password) secrets.set(secretName(id,'imap'),p.inbox_password);
    if (newPassword) secrets.set(secretName(id, 'password'), newPassword);
    if (newClientSecret) secrets.set(secretName(id, 'oauth_client_secret'), newClientSecret);
    if (newRefresh) secrets.set(secretName(id, 'oauth_refresh_token'), newRefresh);
    audit(userId, existing ? 'Email Account Updated' : 'Email Account Created', 'email_account', id,
      `${provider} account for ${senderEmail}${needsSecret ? ' (credentials replaced)' : ''}`);
  })();
  if (changed || newRefresh || newClientSecret) require('./emailOAuthService').forgetToken(id);
  return publicAccount(getAccountRow(id));
}

function saveCompanyIdentity(payload = {}, userId = null) {
  const p = payload || {};
  const email = String(p.company_email || '').trim();
  if (email && !isValidEmail(email)) throw new Error('The company email address is not valid.');
  const db = getDb();
  db.transaction(() => {
    for (const k of COMPANY_KEYS) if (Object.prototype.hasOwnProperty.call(p, k)) plainSet(k, String(p[k] == null ? '' : p[k]).slice(0, 5000));
    audit(userId, 'Email Identity Updated', 'email_settings', null, 'Company email identity changed');
  })();
  return getCompanyIdentity();
}

function saveTimezone(tz, userId = null) {
  const v = String(tz || '').trim();
  if (!isValidTimezone(v)) throw new Error('That is not a valid timezone name (for example Asia/Karachi).');
  plainSet('timezone', v);
  audit(userId, 'Email Timezone Changed', 'email_settings', null, `Email timezone set to ${v}`);
  return v;
}

/** The configured port could not be reached but the alternate one works: remember the working one (audited), so every later send uses it. */
function applyTransportFallback(accountId, alt, note) {
  getDb().prepare("UPDATE email_accounts SET smtp_port = ?, encryption = ?, updated_at = datetime('now') WHERE id = ?").run(alt.smtp_port, alt.encryption, accountId);
  audit(null, 'Email SMTP Port Switched', 'email_account', accountId, `${note || 'Connection fallback'}: now ${alt.smtp_port} / ${alt.encryption}`);
}

/** The person pressed "Apply" on the diagnostics advice: only the two standard combinations are accepted. */
function applySuggestedPort(alt, userId = null) {
  const a = alt || {};
  const ok = (Number(a.smtp_port) === 587 && a.encryption === 'starttls') || (Number(a.smtp_port) === 465 && a.encryption === 'ssl');
  if (!ok) throw new Error('Only port 465 with SSL/TLS, or port 587 with STARTTLS, can be applied.');
  const acct = getAccountRow(a.accountId); if (!acct || acct.provider_type !== 'smtp') throw new Error('Save an SMTP account first.');
  getDb().prepare("UPDATE email_accounts SET smtp_port = ?, encryption = ?, last_test_at = NULL, last_test_ok = NULL, last_test_error = NULL, updated_at = datetime('now') WHERE id = ?").run(Number(a.smtp_port), a.encryption, acct.id);
  audit(userId, 'Email SMTP Port Changed', 'email_account', acct.id, `Applied ${a.smtp_port} / ${a.encryption} from the connection diagnostics`);
  return publicAccount(getAccountRow(acct.id));
}

function recordTestResult(accountId, ok, errorText) {
  getDb().prepare("UPDATE email_accounts SET last_test_at=datetime('now'), last_test_ok=?, last_test_error=? WHERE id=?")
    .run(ok ? 1 : 0, ok ? null : String(errorText || '').slice(0, 500), accountId);
}

module.exports = {
  activeAccounts, DEFAULT_TIMEZONE, getSettings, getAccountForSending, saveAccount, saveCompanyIdentity, saveTimezone, getTimezone, getCompanyIdentity,
  recordTestResult, applyTransportFallback, applySuggestedPort, plainGet, plainSet
};
