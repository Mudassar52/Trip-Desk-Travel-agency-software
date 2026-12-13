const crypto = require('crypto');
const mime = require('./mime'); const { parseMessage } = require('./gmailParse');

class ProviderError extends Error { constructor(code, message) { super(message); this.code = code; } }
const pe = (c, m) => new ProviderError(c, m);
const GOOGLE = { auth: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', revoke: 'https://oauth2.googleapis.com/revoke', userinfo: 'https://openidconnect.googleapis.com/v1/userinfo', api: 'https://gmail.googleapis.com/gmail/v1/users/me',
  scopes: { send: 'https://www.googleapis.com/auth/gmail.send', read: 'https://www.googleapis.com/auth/gmail.readonly', identity: ['openid', 'email'] } };
const MS = { auth: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize', token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token', me: 'https://graph.microsoft.com/v1.0/me', send: 'https://graph.microsoft.com/v1.0/me/sendMail',
  scopes: { send: 'https://graph.microsoft.com/Mail.Send', read: 'https://graph.microsoft.com/Mail.Read', identity: ['offline_access', 'User.Read'] } };
const form = (o) => new URLSearchParams(o).toString();

/**
 * Talks to Google / Microsoft over HTTPS only (port 443) - this is what makes it work on Render Free, which blocks SMTP ports.
 * `fetch` and `now` are injected so tests use a fake provider. Short-lived access tokens are cached in memory only; refresh tokens are passed in decrypted by the caller
 * for the duration of one call and never stored here.
 * Error codes: NOT_CONFIGURED, AUTH (sign-in expired/revoked), SCOPE (permission missing), NO_INTERNET (nothing was sent), SENDING_INTERRUPTED (cut off DURING send:
 * the mail may have gone out, so it is never retried automatically), RATE_LIMIT, UNAVAILABLE, API_DISABLED, REJECTED.
 */
function createProviders({ fetch: f = globalThis.fetch, google = null, microsoft = null, smtpSend = null, smtpVerify = null, now = () => Date.now() }) {
  const cache = new Map();
  const cfg = (provider) => { const c = provider === 'gmail' ? google : provider === 'outlook' ? microsoft : null; if (!c || !c.clientId || !c.clientSecret || !c.redirectUri) throw pe('NOT_CONFIGURED', `${provider === 'gmail' ? 'Google' : 'Microsoft'} sign-in is not set up on this server.`); return c; };
  const configured = () => ({ gmail: !!(google && google.clientId && google.clientSecret && google.redirectUri), outlook: !!(microsoft && microsoft.clientId && microsoft.clientSecret && microsoft.redirectUri), smtp: !!smtpSend });
  async function http(url, opts, { during = false } = {}) { try { return await f(url, opts); } catch (_) { throw pe(during ? 'SENDING_INTERRUPTED' : 'NO_INTERNET', during ? 'The connection was lost while sending; the email may or may not have been delivered.' : 'The email service could not be reached.'); } }
  const json = async (res) => { const t = await res.text(); try { return t ? JSON.parse(t) : {}; } catch (_) { return { _raw: t }; } };
  function classify(res, j) {
    const text = JSON.stringify(j); const reason = (j.error && (j.error.status || (j.error.errors && j.error.errors[0] && j.error.errors[0].reason) || j.error.code)) || '';
    if (res.status === 401) return pe('AUTH', 'The sign-in was refused. Connect the account again.');
    if (res.status === 403 && /insufficient|PERMISSION|ErrorAccessDenied|Authorization_RequestDenied/i.test(`${reason} ${text}`)) return pe('SCOPE', 'The account has not given the permission needed for this. Connect it again and accept all permissions.');
    if (res.status === 403 && /accessNotConfigured|has not been used|disabled/i.test(text)) return pe('API_DISABLED', 'The Gmail API is not enabled in the Google Cloud project.');
    if (res.status === 429 || /rateLimit|RESOURCE_EXHAUSTED|TooManyRequests|ApplicationThrottled/i.test(`${reason}`)) return pe('RATE_LIMIT', 'The email service asked us to slow down.');
    if (res.status >= 500) return pe('UNAVAILABLE', 'The email service is temporarily unavailable.');
    return pe('REJECTED', `The email service rejected the request (${res.status}).`);
  }

  function authUrl(provider, { state, challenge, scopes, loginHint }) {
    const c = cfg(provider); const p = { client_id: c.clientId, redirect_uri: c.redirectUri, response_type: 'code', scope: scopes.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256' };
    if (provider === 'gmail') Object.assign(p, { access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true' }); else Object.assign(p, { response_mode: 'query', prompt: 'consent' });
    if (loginHint) p.login_hint = loginHint; return `${provider === 'gmail' ? GOOGLE.auth : MS.auth}?${form(p)}`;
  }
  const scopesFor = (provider, { inbox }) => { const S = provider === 'gmail' ? GOOGLE.scopes : MS.scopes; return [...S.identity, S.send, ...(inbox ? [S.read] : [])]; };

  async function exchangeCode(provider, { code, verifier }) {
    const c = cfg(provider); const res = await http(provider === 'gmail' ? GOOGLE.token : MS.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: c.redirectUri, grant_type: 'authorization_code', code_verifier: verifier }) });
    const j = await json(res); if (!res.ok) throw pe(j.error === 'invalid_client' ? 'NOT_CONFIGURED' : 'AUTH', j.error === 'invalid_client' ? 'The server\'s sign-in client id/secret was rejected.' : `The provider could not complete the sign-in (${j.error || res.status}).`);
    if (!j.refresh_token) throw pe('AUTH', 'No long-lived sign-in was returned. Remove this app in your account\'s permissions page and connect again.');
    const granted = String(j.scope || '').split(/\s+/).filter(Boolean); let email = '';
    if (provider === 'gmail') { const u = await json(await http(GOOGLE.userinfo, { headers: { Authorization: `Bearer ${j.access_token}` } })); email = u.email_verified === false ? '' : (u.email || ''); }
    else { const u = await json(await http(MS.me, { headers: { Authorization: `Bearer ${j.access_token}` } })); email = u.mail || u.userPrincipalName || ''; }
    if (!email) throw pe('AUTH', 'The account\'s email address could not be confirmed.');
    return { refreshToken: j.refresh_token, accessToken: j.access_token, expiresIn: Number(j.expires_in) || 3600, scopes: granted, email };
  }

  async function accessToken(account, refreshToken) {
    const hit = cache.get(account.id); if (hit && hit.exp > now() + 60000 && hit.rt === refreshToken) return hit.token;
    const c = cfg(account.provider); const res = await http(account.provider === 'gmail' ? GOOGLE.token : MS.token, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }) });
    const j = await json(res); if (!res.ok || !j.access_token) throw pe(j.error === 'invalid_grant' ? 'AUTH' : (res.status >= 500 ? 'UNAVAILABLE' : 'AUTH'), j.error === 'invalid_grant' ? 'The sign-in has expired or was revoked. Connect the account again.' : `The provider refused the access request (${j.error || res.status}).`);
    cache.set(account.id, { token: j.access_token, exp: now() + (Number(j.expires_in) || 3600) * 1000, rt: refreshToken }); return j.access_token;
  }
  const forget = (id) => cache.delete(id);

  /** msg: { from:{name,email}, to, cc, bcc, subject, html, text, attachments:[{name,mime,buffer}] } -> { providerMessageId } */
  /** Sending through an HTTPS mail service (works where SMTP ports are blocked, e.g. Render Free). The sender must be on a domain verified with that service. */
  const API_MAIL = {
    resend: (key, m) => ({ url: 'https://api.resend.com/emails', headers: { Authorization: `Bearer ${key}`, 'Idempotency-Key': m.messageId || undefined },
      body: { from: m.from.name ? `${m.from.name.replace(/[<>"\r\n]/g, '')} <${m.from.email}>` : m.from.email, to: m.to, cc: m.cc.length ? m.cc : undefined, bcc: m.bcc.length ? m.bcc : undefined, subject: m.subject, html: m.html, text: m.text,
        attachments: m.attachments.map((a) => ({ filename: a.name, content: a.buffer.toString('base64') })) }, id: (j) => j.id }),
    brevo: (key, m) => ({ url: 'https://api.brevo.com/v3/smtp/email', headers: { 'api-key': key },
      body: { sender: { name: m.from.name || undefined, email: m.from.email }, to: m.to.map((email) => ({ email })), cc: m.cc.length ? m.cc.map((email) => ({ email })) : undefined, bcc: m.bcc.length ? m.bcc.map((email) => ({ email })) : undefined,
        subject: m.subject, htmlContent: m.html || undefined, textContent: m.html ? undefined : m.text, attachment: m.attachments.length ? m.attachments.map((a) => ({ name: a.name, content: a.buffer.toString('base64') })) : undefined }, id: (j) => j.messageId }),
  };
  async function sendViaApi(account, key, msg) {
    const req = API_MAIL[account.provider](key, { ...msg, to: msg.to.map(mime.addr), cc: msg.cc.map(mime.addr), bcc: msg.bcc.map(mime.addr), attachments: msg.attachments || [] });
    const headers = Object.fromEntries(Object.entries({ 'Content-Type': 'application/json', Accept: 'application/json', ...req.headers }).filter(([, v]) => v));
    const res = await http(req.url, { method: 'POST', headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(30000) }, { during: true });
    const j = await json(res);
    if (res.ok) return { providerMessageId: req.id(j) || null };
    const err = classify(res, j);
    if (res.status === 400 || res.status === 403 || res.status === 422) err.message = `The mail service refused this message: ${String(j.message || j.error || '').slice(0, 200) || res.status}. Check that the sender domain is verified there.`;
    if (res.status === 401) err.message = 'The mail service refused the API key. Check the key and try again.';
    throw err;
  }
  async function send(account, secret, msg) {
    if (account.provider === 'resend' || account.provider === 'brevo') return sendViaApi(account, secret, msg);
    if (account.provider === 'smtp') {
      if (!smtpSend) throw pe('NOT_CONFIGURED', 'SMTP is not enabled on this server.'); const raw = mime.build({ ...msg, includeBcc: false });
      try { await smtpSend({ ...account.smtp, password: secret }, raw, { from: msg.from.email, to: [...msg.to, ...msg.cc, ...msg.bcc] }); } catch (e) { throw pe(/auth|535|credentials/i.test(e.message) ? 'AUTH' : /ECONN|ETIMEDOUT|ENOTFOUND|ESOCKET/i.test(`${e.code} ${e.message}`) ? 'NO_INTERNET' : 'REJECTED', 'The mail server did not accept the message.'); } return { providerMessageId: null };
    }
    let token = await accessToken(account, secret);                       // a failure here means nothing was sent
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      if (account.provider === 'gmail') { const raw = mime.build({ ...msg, includeBcc: true }).toString('base64url'); res = await http(`${GOOGLE.api}/messages/send`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ raw }) }, { during: true }); }
      else { const r = (l) => l.map((a) => ({ emailAddress: { address: mime.addr(a) } }));
        res = await http(MS.send, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: { subject: (mime.word(msg.subject), msg.subject), body: { contentType: msg.html ? 'HTML' : 'Text', content: msg.html || msg.text || '' }, toRecipients: r(msg.to), ccRecipients: r(msg.cc), bccRecipients: r(msg.bcc),
          attachments: msg.attachments.map((a) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.name, contentType: a.mime, contentBytes: a.buffer.toString('base64') })) }, saveToSentItems: true }) }, { during: true }); }
      if (res.status === 401 && attempt === 0) { forget(account.id); token = await accessToken(account, secret); continue; }       // expired access token: refresh once, then send (safe: a 401 means nothing was sent)
      const j = res.status === 202 ? {} : await json(res); if (res.ok) return { providerMessageId: j.id || null }; throw classify(res, j);
    }
    throw pe('AUTH', 'The sign-in was refused.');
  }

  async function revoke(account, secret) { forget(account.id); if (account.provider !== 'gmail' || !secret) return false; try { const r = await http(GOOGLE.revoke, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form({ token: secret }) }); return r.ok; } catch (_) { return false; } }

  /** Newest INBOX messages (Gmail only, needs gmail.readonly). Plain text + metadata only. */
  async function fetchInbox(account, secret, { max = 25 } = {}) {
    if (account.provider !== 'gmail') throw pe('NOT_CONFIGURED', 'Reading the inbox is available for Gmail accounts only.');
    const token = await accessToken(account, secret); const g = async (path) => { const res = await http(`${GOOGLE.api}${path}`, { headers: { Authorization: `Bearer ${token}` } }); const j = await json(res); if (!res.ok) throw classify(res, j); return j; };
    const list = await g(`/messages?${form({ labelIds: 'INBOX', maxResults: String(Math.min(Math.max(max, 1), 50)) })}`); const out = [];
    for (const m of list.messages || []) out.push(parseMessage(await g(`/messages/${encodeURIComponent(m.id)}?format=full`)));
    return out;
  }
  return { verifySmtp: (smtp) => (smtpVerify ? smtpVerify(smtp) : Promise.resolve()), configured, authUrl, scopesFor, exchangeCode, send, revoke, fetchInbox, forget, ProviderError, GOOGLE, MS, newVerifier: () => crypto.randomBytes(48).toString('base64url') };
}
module.exports = { createProviders, ProviderError };
