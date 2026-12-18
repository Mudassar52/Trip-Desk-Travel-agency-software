const oauth = require('./emailOAuthService');

/**
 * Gmail REST API client for the optional Inbox (Email project). Plain fetch, no extra library. Read / star / archive / trash are done on Gmail itself,
 * so the Gmail website and this application always agree. Messages are fetched as `format=full` JSON and decoded here.
 */
const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
let fetchImpl = null;
function _useFetchForTests(f) { fetchImpl = f; }
const doFetch = (...a) => (fetchImpl || fetch)(...a);

function err(code, message) { return Object.assign(new Error(message), { gmailCode: code }); }

async function call(account, path, { method = 'GET', body } = {}, retried = false) {
  const token = await oauth.accessToken(account);
  let res, text;
  try { res = await doFetch(`${BASE}${path}`, { method, signal: AbortSignal.timeout(40000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); text = await res.text(); }
  catch (e) { throw err('NO_INTERNET', 'Gmail could not be reached. Check the internet connection.'); }
  if (res.status === 401 && !retried) { oauth.forgetToken(account.id); return call(account, path, { method, body }, true); }
  let j = {}; try { j = text ? JSON.parse(text) : {}; } catch (_) { /* non-JSON */ }
  if (res.ok) {
    if (path === '/messages/send' && !j?.id) throw err('SENDING_INTERRUPTED','Gmail did not confirm acceptance.');
    return j;
  }
  const reason = (j.error && (j.error.status || (j.error.errors && j.error.errors[0] && j.error.errors[0].reason))) || '';
  if (res.status === 401) throw err('AUTH', 'Gmail refused the sign-in. Sign in with Google again.');
  if (res.status === 403 && /insufficient|PERMISSION/i.test(`${reason} ${text}`)) throw err('SCOPE', 'The Google sign-in does not allow reading mail. Sign in with Google again and accept all permissions.');
  if (res.status === 403 && /accessNotConfigured|has not been used|disabled/i.test(text)) throw err('API_DISABLED', 'The Gmail API is not enabled for your Google Cloud project. Enable "Gmail API" there.');
  if (res.status === 429 || /rateLimit|RESOURCE_EXHAUSTED/i.test(reason)) throw err('RATE_LIMIT', 'Gmail asked us to slow down. Try again in a few minutes.');
  if (res.status === 404) throw err('NOT_FOUND', 'That message no longer exists in Gmail.');
  if (res.status >= 500) throw err('UNAVAILABLE', 'Gmail is temporarily unavailable.');
  throw err('GMAIL_ERROR', `Gmail returned an error (${res.status}).`);
}

/** Cheap sign-in check used by "Test Connection" (HTTPS only, no mail port needed). */
const profile = (account) => call(account, '/profile');

/**
 * Sends one finished RFC 822 message (Buffer) through the Gmail API over HTTPS (port 443), for computers/networks where the mail ports 465/587 are blocked.
 * Error codes are chosen so that a failure BEFORE the message left (token, sign-in) is a plain error, while a network failure DURING the send is
 * reported as 'sending' (the mail may already be accepted, so it must never be retried automatically).
 */
async function sendRaw(account, rawBuffer) {
  await oauth.accessToken(account);                      // separate step: a failure here means nothing was sent
  const raw = Buffer.from(rawBuffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  try { return await call(account, '/messages/send', { method: 'POST', body: { raw } }); }
  catch (e) { if (e && e.gmailCode === 'NO_INTERNET') e.gmailCode = 'SENDING_INTERRUPTED'; throw e; }
}

/** Ids of INBOX messages, newest first. afterEpoch (seconds) limits to recent mail. Up to `max` ids over at most 3 pages. */
async function listInboxIds(account, { afterEpoch, max = 50 } = {}) {
  const ids = []; let pageToken = '';
  for (let page = 0; page < 3 && ids.length < max; page++) {
    const q = new URLSearchParams({ labelIds: 'INBOX', maxResults: String(Math.min(50, max - ids.length)) });
    if (afterEpoch) q.set('q', `after:${Math.floor(afterEpoch)}`);
    if (pageToken) q.set('pageToken', pageToken);
    const j = await call(account, `/messages?${q}`);
    for (const m of j.messages || []) ids.push(m.id);
    pageToken = j.nextPageToken; if (!pageToken) break;
  }
  return ids;
}
const getLabels = async (account, id) => (await call(account, `/messages/${encodeURIComponent(id)}?format=minimal`)).labelIds || [];
const getFull = (account, id) => call(account, `/messages/${encodeURIComponent(id)}?format=full`);
const modify = (account, id, add = [], remove = []) => call(account, `/messages/${encodeURIComponent(id)}/modify`, { method: 'POST', body: { addLabelIds: add, removeLabelIds: remove } });
const trash = (account, id) => call(account, `/messages/${encodeURIComponent(id)}/trash`, { method: 'POST' });
async function getAttachment(account, messageId, attachmentId) {
  const j = await call(account, `/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`);
  return Buffer.from(String(j.data || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/* ----------------------------------------------------------- decoding */
const header = (headers, name) => { const h = (headers || []).find((x) => String(x.name).toLowerCase() === name.toLowerCase()); return h ? String(h.value) : ''; };
function decodeBody(data, contentType) {
  if (!data) return '';
  const buf = Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const cs = /charset="?([\w-]+)"?/i.exec(contentType || ''); 
  try { return new TextDecoder(cs ? cs[1] : 'utf-8').decode(buf); } catch (_) { return buf.toString('utf8'); }
}
/** "Name <a@b.com>" -> { name, email } (first address). Encoded words (=?utf-8?...?=) are decoded. */
function decodeWords(s) {
  return String(s).replace(/=\?([\w-]+)\?([bBqQ])\?([^?]*)\?=/g, (m, cs, enc, txt) => {
    try { const buf = enc.toLowerCase() === 'b' ? Buffer.from(txt, 'base64') : Buffer.from(txt.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1'); return new TextDecoder(cs).decode(buf); } catch (_) { return m; }
  });
}
function parseAddress(v) {
  const s = decodeWords(v || '').trim(); const m = /^(.*?)<([^>]+)>/.exec(s);
  return m ? { name: m[1].replace(/^["'\s]+|["'\s]+$/g, ''), email: m[2].trim().toLowerCase() } : { name: '', email: s.replace(/[<>"]/g, '').trim().toLowerCase() };
}
function walk(part, out) {
  if (!part) return;
  const mime = String(part.mimeType || '').toLowerCase();
  const ctype = header(part.headers, 'Content-Type');
  if (part.filename && part.body && (part.body.attachmentId || part.body.size)) out.attachments.push({ file_name: part.filename, mime_type: mime, size_bytes: part.body.size || 0, provider_attachment_id: part.body.attachmentId || null });
  else if (mime === 'text/html' && part.body && part.body.data) out.html += decodeBody(part.body.data, ctype);
  else if (mime === 'text/plain' && part.body && part.body.data) out.text += decodeBody(part.body.data, ctype);
  for (const p of part.parts || []) walk(p, out);
}
/** Gmail `format=full` message -> the fields we store. */
function parseMessage(m) {
  const h = (m.payload && m.payload.headers) || []; const out = { html: '', text: '', attachments: [] };
  walk(m.payload, out);
  const from = parseAddress(header(h, 'From'));
  const labels = m.labelIds || [];
  return {
    provider_id: m.id, thread_id: m.threadId || null, from_name: from.name, from_email: from.email, to_emails: decodeWords(header(h, 'To')), cc_emails: decodeWords(header(h, 'Cc')),
    subject: decodeWords(header(h, 'Subject')), snippet: m.snippet || '', body_html: out.html, body_text: out.text, attachments: out.attachments,
    received_at: new Date(Number(m.internalDate) || Date.now()).toISOString().replace('T', ' ').slice(0, 19),
    is_read: !labels.includes('UNREAD'), is_starred: labels.includes('STARRED'), is_archived: !labels.includes('INBOX')
  };
}

module.exports = { profile, sendRaw, listInboxIds, getLabels, getFull, modify, trash, getAttachment, parseMessage, parseAddress, decodeWords, _useFetchForTests };
