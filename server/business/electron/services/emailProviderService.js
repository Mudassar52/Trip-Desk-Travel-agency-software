const settingsService = require('./emailSettingsService');
const repo = require('./emailRepository');
const attachmentService = require('./emailAttachmentService');
const { parseAddressList, safeHeader, sanitizeHtml, htmlToText, isValidEmail } = require('./emailValidation');

/**
 * Email Provider Service (Email project, Phase 1): the ONLY place that talks to a mail server.
 * Sends through SMTP (also Gmail with an app password) or Gmail OAuth2, via Nodemailer.
 *
 * Status honesty: a server accepting the mail means "Sent", never "Delivered". "Delivery Confirmed" is reserved for real provider
 * evidence (none exists for plain SMTP). If a timeout happens after the message was handed over, the result is "Delivery Unknown"
 * and it is NEVER retried automatically, because the server may already have sent it.
 */
const CONNECT_TIMEOUT_MS = 15000;
const SOCKET_TIMEOUT_MS = 45000;

let transportFactory = null;
/** Tests only: supply a fake transport instead of Nodemailer. Pass null to restore. */
function _useTransportFactoryForTests(f) { transportFactory = f; }

function loadNodemailer() {
  try { return require('nodemailer'); }
  catch (_) { throw Object.assign(new Error('The email library (nodemailer) is not installed. Run "npm install" in the project folder.'), { emailCode: 'LIBRARY_MISSING' }); }
}

/** Maps a Gmail API error to the shape classifyError() already understands (same labels the person sees for SMTP). */
function gmailToMailError(e) {
  const m = (e && e.message) || 'Gmail error';
  switch (e && e.gmailCode) {
    case 'NOT_SIGNED_IN': case 'AUTH': case 'SCOPE': return Object.assign(new Error(m), { code: 'EAUTH', responseCode: 535 });
    case 'NO_INTERNET': return Object.assign(new Error(m), { code: 'ENETUNREACH' });
    case 'SENDING_INTERRUPTED': return Object.assign(new Error('The connection dropped while the message was being sent.'), { code: 'ESOCKET', command: 'DATA' });
    case 'RATE_LIMIT': case 'UNAVAILABLE': return Object.assign(new Error(m), { responseCode: 450 });
    default: return Object.assign(new Error(m), { code: 'EMESSAGE' });
  }
}

/**
 * Gmail (OAuth2) sends through the Gmail API over HTTPS (port 443) instead of SMTP, so it keeps working when the mail ports 465/587 are blocked
 * by a firewall, antivirus or internet provider. Exposes the same verify()/sendMail() the SMTP transport has, so the rest of the code is unchanged.
 */
function gmailApiTransport(account, nodemailer) {
  const gmailApi = require('./emailGmailApi');
  return {
    async verify() { try { await gmailApi.profile(account); return true; } catch (e) { throw gmailToMailError(e); } },
    async sendMail(mail) {
      let raw;
      try {
        const MailComposer = require('nodemailer/lib/mail-composer');
        const node = new MailComposer(mail).compile(); node.keepBcc = true;     // Gmail reads Bcc from the message and removes it before delivery
        raw = await new Promise((resolve, reject) => node.build((err, buf) => (err ? reject(err) : resolve(buf))));
      } catch (e) { throw Object.assign(new Error(e.message || 'The message could not be built.'), { code: e.code || 'EMESSAGE' }); }
      try {
        const r = await gmailApi.sendRaw(account, raw);
        const all = [].concat(mail.to || [], mail.cc || [], mail.bcc || []);
        return { messageId: r && r.id, accepted: all, rejected: [], response: 'Gmail API: accepted' };
      } catch (e) { throw gmailToMailError(e); }
    }
  };
}

/**
 * "Gmail through Google Apps Script": the person pastes a small script into their own Google account and deploys it as a web app. This program
 * sends it the mail over HTTPS (port 443) and the script sends it with that Gmail account. No mail port, no Google Cloud project, no OAuth.
 * A failure BEFORE the request leaves is a plain error; a network failure while waiting for the answer is "Delivery Unknown" (never auto-retried).
 */
function scriptTransport(account) {
  const url = account.smtp_host; const token = account.password;
  const mailErr = (message, extra = {}) => Object.assign(new Error(message), { code: 'EMESSAGE', ...extra });
  async function post(body, { sending }) {
    let res, text;
    try { res = await fetch(url, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, token }), signal: AbortSignal.timeout(SOCKET_TIMEOUT_MS) }); text = await res.text(); }
    catch (e) { throw sending ? Object.assign(new Error('The connection dropped while the message was being sent.'), { code: 'ESOCKET', command: 'DATA' }) : Object.assign(new Error('Google could not be reached. Check the internet connection.'), { code: 'ENETUNREACH' }); }
    let j = null; try { j = JSON.parse(text); } catch (_) { /* not JSON */ }
    if (!j && sending) throw mailErr('No send confirmation.', { code: 'ESOCKET', command: 'DATA' });
    if (!j) throw mailErr('Google did not answer like the mail script. Open the Apps Script, press Deploy > Manage deployments, and make sure "Who has access" is set to "Anyone", then Save Settings again with the newest /exec URL.');
    if (!j.ok) {
      if (j.error === 'BAD_TOKEN') throw mailErr('The secret code does not match the one written in the Apps Script. Copy the script from this page again so both are the same.');
      if (/too many times|quota|limit/i.test(String(j.error))) throw mailErr(`Gmail daily sending limit reached. ${j.error}`, { responseCode: 450 });
      throw mailErr(`The Gmail script reported: ${String(j.error || 'unknown error').slice(0, 300)}`);
    }
    return j;
  }
  return {
    async verify() { await post({ action: 'ping' }, { sending: false }); return true; },
    async sendMail(mail) {
      const fs = require('fs'); const list = (v) => [].concat(v || []).join(',');
      const attachments = (mail.attachments || []).map((a) => ({ name: a.filename, type: a.contentType || 'application/octet-stream', data: fs.readFileSync(a.path).toString('base64') }));
      const all = [].concat(mail.to || [], mail.cc || [], mail.bcc || []);
      await post({ action: 'send', to: list(mail.to), cc: list(mail.cc), bcc: list(mail.bcc), subject: mail.subject, html: mail.html || '', text: mail.text || '', replyTo: mail.replyTo || '', name: account.sender_name || '', attachments }, { sending: true });
      return { messageId: `script-${Date.now()}`, accepted: all, rejected: [], response: 'Gmail script: accepted' };
    }
  };
}

function buildTransport(account) {
  if (transportFactory) return transportFactory(account);
  const nodemailer = loadNodemailer();
  const base = { dnsTimeout: 10000, connectionTimeout: CONNECT_TIMEOUT_MS, greetingTimeout: CONNECT_TIMEOUT_MS, socketTimeout: SOCKET_TIMEOUT_MS };
  if (account.provider_type === 'gmail_oauth') return gmailApiTransport(account, nodemailer);
  if (account.provider_type === 'gmail_script') return scriptTransport(account);
  return nodemailer.createTransport({
    ...base, host: account.smtp_host, port: account.smtp_port,
    secure: account.encryption === 'ssl',
    requireTLS: account.encryption === 'starttls',
    ignoreTLS: account.encryption === 'none',
    auth: account.username ? { user: account.username, pass: account.password } : undefined
  });
}

/** Turns a provider/network error into a stable code + plain-language reason + whether the mail may already have been sent. */
function classifyError(err) {
  const code = err && (err.emailCode || err.code); const cmd = err && err.command; const resp = Number(err && err.responseCode);
  const msg = (err && err.message) || 'Unknown error';
  if (code === 'LIBRARY_MISSING') return { code: 'LIBRARY_MISSING', label: 'Email library missing', message: msg, retryable: false, unknown: false };
  if (code === 'EAUTH' || resp === 535 || resp === 534 || /invalid login|username and password not accepted|authentication/i.test(msg))
    return { code: 'AUTH_FAILURE', label: 'Authentication Failure', message: 'The mail server refused the username or password. For Gmail use an App Password (or OAuth), not the normal password.', retryable: false, unknown: false };
  if (code === 'EENVELOPE' || (resp >= 550 && resp <= 554 && /recipient|mailbox|user unknown|no such user|address/i.test(msg)))
    return { code: 'INVALID_EMAIL', label: 'Invalid Email', message: `The server rejected a recipient address. ${msg}`, retryable: false, unknown: false };
  if (code === 'EMESSAGE' || (resp >= 500 && resp < 600))
    return { code: 'PROVIDER_REJECTION', label: 'Provider Rejection', message: msg, retryable: false, unknown: false };
  if (resp >= 400 && resp < 500) return { code: 'PROVIDER_TEMPORARY', label: 'Provider Rejection (temporary)', message: msg, retryable: true, unknown: false };
  if (code === 'EFILE' || code === 'ENOENT' || /attachment/i.test(msg)) return { code: 'ATTACHMENT_ERROR', label: 'Attachment Error', message: msg, retryable: false, unknown: false };
  if (['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH'].includes(code))
    return { code: 'NO_INTERNET', label: 'Internet Disconnection', message: 'The mail server could not be reached. Check the internet connection and the host name.', retryable: true, unknown: false };
  // Nodemailer can report CONN even after DATA. Only retry a proven setup failure.
  if (/^(Unexpected socket close|Connection closed( unexpectedly)?)$/i.test(msg))
    return { code:'DELIVERY_UNKNOWN',label:'Delivery Unknown',message:'The mail connection closed without confirmation. Check the sending mailbox before resending.',retryable:false,unknown:true };
  if (['ECONNREFUSED','EDNS'].includes(code) || (cmd === 'CONN' && /^(Connection timeout|Greeting never received)$/i.test(msg)))
    return { code: 'SMTP_CONNECTION', label: 'SMTP Connection Error', message: `The office server could not connect to SMTP. ${msg}. Check hosting restrictions on mail ports. On Render Free use Gmail API or Gmail via Google Script.`, retryable: true, unknown: false };
  if (['ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'ETIMEOUT', 'EPIPE'].includes(code)) {
    // Before the message body was sent (connect/handshake/auth) nothing could have been delivered; after that, nobody knows.
    const beforeData = ['EHLO', 'HELO', 'STARTTLS', 'AUTH PLAIN', 'AUTH LOGIN', 'AUTH XOAUTH2', 'MAIL FROM', 'RCPT TO'].includes(cmd);
    return beforeData
      ? { code: 'SMTP_CONNECTION', label: 'SMTP Connection Error', message: `The mail server did not answer in time. ${msg}`, retryable: true, unknown: false }
      : { code: 'DELIVERY_UNKNOWN', label: 'Delivery Unknown', message: 'The connection dropped after the message was handed to the server. It may or may not have been sent; check the mailbox before sending again.', retryable: false, unknown: true };
  }
  return { code: 'SMTP_ERROR', label: 'SMTP Error', message: msg, retryable: false, unknown: false };
}

/**
 * Many networks (some ISPs, antivirus "mail shields", corporate firewalls) block ONE of the two standard SMTP ports. If the configured port cannot even be
 * CONNECTED to, the other standard one is tried once (465 SSL <-> 587 STARTTLS). Nothing has been handed to a server at that stage, so this can never duplicate a mail.
 */
function alternateOf(account) {
  if (account.provider_type !== 'smtp') return null;
  if (Number(account.smtp_port) === 465) return { smtp_port: 587, encryption: 'starttls' };
  if (Number(account.smtp_port) === 587) return { smtp_port: 465, encryption: 'ssl' };
  return null;
}
const portLabel = (a) => `port ${a.smtp_port} (${a.encryption === 'ssl' ? 'SSL/TLS' : 'STARTTLS'})`;

async function testConnection(userId = null, mailboxId) {
  const account = settingsService.getAccountForSending(mailboxId);
  if (!account) throw new Error('Save the email account settings first.');
  try {
    const transport = buildTransport(account);
    await transport.verify();
    settingsService.recordTestResult(account.id, true);
    return { ok: true, message: account.provider_type === 'gmail_script' ? 'Connected to your Gmail script over HTTPS (no mail port needed).' : account.provider_type === 'gmail_oauth' ? 'Connected to Gmail over HTTPS (no mail port needed) and signed in.' : `Connected to ${account.smtp_host}:${account.smtp_port} and signed in.` };
  } catch (err) {
    const c = classifyError(err);
    if(c.unknown)c.message='The mail server did not finish the connection test. Check the hosting network and mail settings.';
    const alt = c.code === 'SMTP_CONNECTION' ? alternateOf(account) : null;
    if (alt) {
      try {
        await buildTransport({ ...account, ...alt }).verify();
        settingsService.applyTransportFallback(account.id, alt, `${portLabel(account)} unreachable`);
        settingsService.recordTestResult(account.id, true);
        return { ok: true, switched: alt, message: `Connected using ${portLabel(alt)}, because ${portLabel(account)} cannot be reached from the office server. The account settings were changed to use it.` };
      } catch (err2) {
        const c2 = classifyError(err2);
        const both = c2.code === 'SMTP_CONNECTION' ? ` ${portLabel(alt)} was tried too and could not be reached either: the connection to ${account.smtp_host} is blocked from the office server. On Render Free use Gmail API or Gmail via Google Script instead of SMTP. Press "Diagnose connection".` : ` (${portLabel(alt)} was tried too: ${c2.label}.)`;
        settingsService.recordTestResult(account.id, false, `${c.label}: ${c.message}${both}`);
        return { ok: false, code: c.code, message: `${c.label}: ${c.message}${both}` };
      }
    }
    settingsService.recordTestResult(account.id, false, `${c.label}: ${c.message}`);
    return { ok: false, code: c.code, message: `${c.label}: ${c.message}` };
  }
}

function formatFrom(account) {
  const name = safeHeader(account.sender_name, 'Sender name').replace(/["<>]/g, '');
  return name ? `"${name}" <${account.sender_email}>` : account.sender_email;
}

/**
 * Sends ONE stored message. Safe to call twice: the first call claims the row atomically, the second finds nothing to claim and
 * returns { skipped: true }. Only Draft/Queued rows (and Failed rows when retry = true) are claimable; Sent, Sending, Rejected,
 * Pending Approval and Delivery Unknown rows are never sent from here.
 */
async function sendStoredMessage(messageId, { retry = false } = {}) {
  const msg = repo.getMessage(messageId);
  if (!msg) throw new Error('Email not found.');
  const claimable = retry ? ['Failed'] : ['Draft', 'Queued'];
  if (msg.approval_status === 'Pending' || msg.approval_status === 'Rejected') return { skipped: true, reason: 'This email has not been approved.', message: msg };
  if (!repo.claimForSending(messageId, claimable)) return { skipped: true, reason: `This email is already ${msg.status}.`, message: repo.getMessage(messageId) };

  const account = settingsService.getAccountForSending(msg.account_id);
  if (!account) { repo.markFailed(messageId, { code: 'NO_ACCOUNT', message: 'No email account is configured.', countAttempt: false }); return { ok: false, message: repo.getMessage(messageId) }; }

  const to = parseAddressList(msg.to_emails); const cc = parseAddressList(msg.cc_emails); const bcc = parseAddressList(msg.bcc_emails);
  if (!to.valid.length || to.invalid.length || cc.invalid.length || bcc.invalid.length) {
    repo.markFailed(messageId, { code: 'INVALID_EMAIL', message: `Invalid address: ${[...to.invalid, ...cc.invalid, ...bcc.invalid].join(', ') || '(no recipient)'}`, countAttempt: false });
    return { ok: false, message: repo.getMessage(messageId) };
  }
  const html = sanitizeHtml(msg.body_html || '');
  const text = msg.body_text || htmlToText(html);
  if (!msg.subject || !msg.subject.trim() || (!html.trim() && !text.trim())) {
    repo.markFailed(messageId, { code: 'EMPTY_MESSAGE', message: 'The email has no subject or no body.', countAttempt: false });
    return { ok: false, message: repo.getMessage(messageId) };
  }
  if (/\{\{\s*\w+\s*\}\}/.test(`${msg.subject} ${html} ${text}`)) {
    repo.markFailed(messageId, { code: 'UNRESOLVED_PLACEHOLDER', message: 'The email still contains an unfilled {{placeholder}}.', countAttempt: false });
    return { ok: false, message: repo.getMessage(messageId) };
  }

  repo.log(messageId, 'attempt', `Sending to ${to.valid.length} recipient(s) via ${account.provider_type}`);
  try {
    const attachments = attachmentService.resolveForSending(messageId);   // throws (EFILE) if a file went missing -> Attachment Error
    const mail = ({
      from: formatFrom(account), to: to.valid, cc: cc.valid.length ? cc.valid : undefined, bcc: bcc.valid.length ? bcc.valid : undefined,
      replyTo: (msg.reply_to || account.reply_to) || undefined, subject: safeHeader(msg.subject, 'Subject'), html, text, attachments: attachments.length ? attachments : undefined,
      list: msg.source === 'automation' ? { unsubscribe: { url: `mailto:${(msg.reply_to || account.reply_to || account.sender_email)}?subject=Unsubscribe`, comment: 'Unsubscribe from automated emails' } } : undefined
    });
    let info;
    try { info = await buildTransport(account).sendMail(mail); }
    catch (firstErr) {
      const fc = classifyError(firstErr); const alt = fc.code === 'SMTP_CONNECTION' ? alternateOf(account) : null;
      if (!alt) throw firstErr;
      info = await buildTransport({ ...account, ...alt }).sendMail(mail);
      try { settingsService.applyTransportFallback(account.id, alt, `${portLabel(account)} unreachable while sending`); repo.log(messageId, 'fallback', `${portLabel(account)} could not be reached; sent through ${portLabel(alt)} and kept it for later mails`, 'warning'); }
      catch { /* A settings write cannot undo provider acceptance. */ }
    }
    const rejected = (info && info.rejected) || [];
    const accepted = (info && info.accepted) || [];
    if (rejected.length && !accepted.length) {
      repo.markFailed(messageId, { code: 'INVALID_EMAIL', message: `The server rejected: ${rejected.join(', ')}` });
    } else {
      repo.markSent(messageId, { providerMessageId: info && info.messageId, providerResponse: info && info.response });
      if (rejected.length) repo.log(messageId, 'partial', `Some recipients were rejected: ${rejected.join(', ')}`, 'warning');
    }
  } catch (err) {
    const c = classifyError(err);
    if (c.unknown) repo.markDeliveryUnknown(messageId, { code: c.code, message: c.message });
    else repo.markFailed(messageId, { code: c.code, message: c.message });
  }
  return { ok: repo.getMessage(messageId).status === 'Sent', message: repo.getMessage(messageId) };
}

/** Sends a one-off test mail to an address the person types. Recorded like any other email (category Test, source test). */
async function sendTestEmail(to, userId = null, mailboxId) {
  const addr = String(to || '').trim();
  if (!isValidEmail(addr)) throw new Error('Enter a valid email address to send the test to.');
  const account = settingsService.getAccountForSending(mailboxId);
  if (!account) throw new Error('Save the email account settings first.');
  const company = settingsService.getCompanyIdentity();
  const html = `<p>This is a test email from <strong>${escapeHtml(company.company_name || 'your travel agency software')}</strong>.</p><p>If you can read this, your email settings work.</p>`;
  const { message } = repo.createMessage({
    account_id: account.id, from_email: account.sender_email, to_emails: addr, reply_to: account.reply_to, subject: 'Test email - email settings check',
    body_html: html, body_text: htmlToText(html), category: 'Test', source: 'test', status: 'Draft', created_by: userId
  });
  const res = await sendStoredMessage(message.id);
  return { ok: res.ok, status: res.message.status, error: res.message.error_message || '', messageId: message.id };
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

module.exports = { alternateOf, testConnection, sendStoredMessage, sendTestEmail, classifyError, _useTransportFactoryForTests };
