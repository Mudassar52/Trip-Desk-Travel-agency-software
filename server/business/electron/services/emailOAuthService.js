const http = require('http');
const crypto = require('crypto');
const secrets = require('./emailSecrets');
const settings = require('./emailSettingsService');

/**
 * "Sign in with Google" for a Gmail account (Email project). Standard desktop-app OAuth: PKCE + a one-shot loopback redirect on 127.0.0.1.
 *  1. the person's own Google Cloud OAuth client id/secret (saved in Email Settings) build the sign-in address;
 *  2. the system browser opens it; Google redirects to http://127.0.0.1:<random port>/ with a code;
 *  3. the code (plus the PKCE verifier) is exchanged for a refresh token, which is stored encrypted (never shown).
 * The loopback server accepts exactly one request with the right `state`, only from this computer, and closes after at most 3 minutes.
 * One scope (https://mail.google.com/) serves both sending (SMTP OAuth2) and the optional Inbox (Gmail API).
 */
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://mail.google.com/';
const TIMEOUT_MS = 180000;

let fetchImpl = null; let openImpl = null;
function _useForTests({ fetch, open } = {}) { fetchImpl = fetch || null; openImpl = open || null; }
const doFetch = (...a) => (fetchImpl || fetch)(...a);
const openBrowser = (url) => (openImpl ? openImpl(url) : require('../../platform').shell.openExternal(url));

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const secretName = (id, kind) => `secret:account:${id}:${kind}`;

/** Sign-in in progress is limited to one at a time. */
let active = null;

async function signIn() {
  if (active) throw new Error('A Google sign-in is already in progress. Finish it in the browser, or wait for it to time out.');
  const account = settings.getAccountForSending();
  if (!account || account.provider_type !== 'gmail_oauth') throw new Error('Choose "Gmail (OAuth2)" and save the client ID and client secret first.');
  if (!secrets.available()) throw new Error('This computer cannot protect passwords and keys (the Windows secure storage is not available), so the sign-in cannot be saved.');
  if (!account.oauth_client_id || !account.oauth_client_secret) throw new Error('Save the Google OAuth client ID and client secret first.');

  const verifier = b64url(crypto.randomBytes(48)); const challenge = b64url(crypto.createHash('sha256').update(verifier).digest()); const state = b64url(crypto.randomBytes(24));
  let server; let timer;
  active = true;
  try {
    const code = await new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (u.pathname !== '/') { res.writeHead(404); return res.end(); }
        const page = (msg) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(`<!doctype html><meta charset="utf-8"><title>Sign-in</title><body style="font-family:Arial;padding:40px"><h3>${msg}</h3><p>You can close this window and return to the application.</p>`); };
        if (u.searchParams.get('state') !== state) { page('This sign-in link is not valid.'); return; }      // wrong / replayed state: ignored, keep waiting
        const err = u.searchParams.get('error'); const c = u.searchParams.get('code');
        if (err) { page('Sign-in was cancelled.'); return reject(new Error(err === 'access_denied' ? 'The Google sign-in was cancelled.' : `Google refused the sign-in (${err}).`)); }
        if (!c) { page('No sign-in code was received.'); return reject(new Error('Google did not send a sign-in code.')); }
        page('Signed in. Return to the application.'); resolve(c);
      });
      server.on('error', reject);
      server.listen(0, '127.0.0.1', async () => {
        const port = server.address().port; account._redirect = `http://127.0.0.1:${port}`;
        const url = `${AUTH_URL}?${new URLSearchParams({ client_id: account.oauth_client_id, redirect_uri: account._redirect, response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent',
          code_challenge: challenge, code_challenge_method: 'S256', state, login_hint: account.sender_email || '' })}`;
        timer = setTimeout(() => reject(new Error('The Google sign-in timed out. Try again.')), TIMEOUT_MS);
        try { await openBrowser(url); } catch (e) { reject(new Error('The browser could not be opened.')); }
      });
    });
    const res = await doFetch(TOKEN_URL, { method: 'POST', signal: AbortSignal.timeout(20000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: account.oauth_client_id, client_secret: account.oauth_client_secret, redirect_uri: account._redirect, grant_type: 'authorization_code', code_verifier: verifier }).toString() });
    const text = await res.text(); let j = {}; try { j = JSON.parse(text); } catch (_) { /* handled below */ }
    if (!res.ok) throw new Error(j.error === 'invalid_client' ? 'Google rejected the client ID / secret. Check them in Email Settings.' : `Google could not complete the sign-in (${j.error || res.status}).`);
    if (!j.refresh_token) throw new Error('Google did not return a long-lived sign-in. Remove this app at myaccount.google.com/permissions and sign in again.');
    secrets.set(secretName(account.id, 'oauth_refresh_token'), j.refresh_token);
    return { ok: true, message: 'Signed in with Google. The account can now send and (if enabled) receive mail.' };
  } finally { clearTimeout(timer); if (server) server.close(); active = null; }
}

/** Short-lived access token from the stored refresh token (cached until shortly before it expires). */
const cache = new Map();
async function accessToken(account) {
  const hit = cache.get(account.id);
  if (hit && hit.exp > Date.now() + 60000) return hit.token;
  if (!account.oauth_client_id || !account.oauth_client_secret || !account.oauth_refresh_token) throw Object.assign(new Error('Sign in with Google first (Email Settings).'), { gmailCode: 'NOT_SIGNED_IN' });
  let res;
  try {
    res = await doFetch(TOKEN_URL, { method: 'POST', signal: AbortSignal.timeout(20000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: account.oauth_client_id, client_secret: account.oauth_client_secret, refresh_token: account.oauth_refresh_token, grant_type: 'refresh_token' }).toString() });
  } catch (e) { throw Object.assign(new Error('Google could not be reached.'), { gmailCode: 'NO_INTERNET' }); }
  const text = await res.text(); let j = {}; try { j = JSON.parse(text); } catch (_) { /* below */ }
  if (!res.ok || !j.access_token) throw Object.assign(new Error(j.error === 'invalid_grant' ? 'The Google sign-in has expired or was revoked. Sign in again.' : `Google refused the access request (${j.error || res.status}).`), { gmailCode: 'AUTH' });
  cache.set(account.id, { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 });
  return j.access_token;
}
const forgetToken = (id) => cache.delete(id);

module.exports = { signIn, accessToken, forgetToken, SCOPE, _useForTests };
