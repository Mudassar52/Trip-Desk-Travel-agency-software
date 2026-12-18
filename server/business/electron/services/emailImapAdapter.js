/**
 * IMAP access for the optional Inbox on non-Gmail accounts (Email project). Uses the optional libraries `imapflow` and `mailparser`
 * (listed under optionalDependencies; "npm install" adds them). If they are missing, the Inbox says so instead of failing.
 * Only INBOX is read. Every function opens its own short connection (no long-lived socket to keep healthy).
 */
let libs = null;
function _useLibsForTests(l) { libs = l; }
function load() {
  if (libs) return libs;
  try { return { ImapFlow: require('imapflow').ImapFlow, simpleParser: require('mailparser').simpleParser }; }
  catch (e) {
    const why = String((e && e.message) || e).split('\n')[0];
    throw Object.assign(new Error(`The IMAP libraries (imapflow, mailparser) could not be loaded (${why}). Open a terminal in the project folder and run: npm install imapflow mailparser - then restart the application. The Inbox tab in Email Settings has a "Check libraries" button that shows the exact problem.`), { imapCode: 'LIBRARY_MISSING' });
  }
}

/** smtp.gmail.com -> imap.gmail.com, smtp.office365.com -> outlook.office365.com, smtp.example.com -> imap.example.com, mail.example.com stays. */
function deriveHost(smtpHost) {
  const h = String(smtpHost || '').trim().toLowerCase();
  if (!h) return null;
  if (h === 'smtp.office365.com' || h === 'smtp-mail.outlook.com') return 'outlook.office365.com';
  if (h === 'smtpout.secureserver.net') return 'imap.secureserver.net';
  if (h.startsWith('smtp.')) return `imap.${h.slice(5)}`;
  if (h.startsWith('mail.') || h.startsWith('imap.')) return h;
  return null;
}

function classify(e) {
  const code = e && (e.code || e.imapCode); const msg = String((e && e.message) || '');
  if (code === 'LIBRARY_MISSING') return { code, message: e.message };
  if (/auth|login|credentials|invalid password|AUTHENTICATIONFAILED/i.test(`${msg} ${e && e.responseText}`)) return { code: 'AUTH', message: 'The mail server refused the username or password for incoming mail. Gmail needs IMAP switched on and an App Password.' };
  if (['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH'].includes(code)) return { code: 'NO_INTERNET', message: 'The incoming mail server could not be reached.' };
  return { code: 'IMAP_ERROR', message: `Incoming mail error: ${msg || 'unknown'}` };
}

async function withInbox(cfg, fn) {
  const { ImapFlow } = load();
  const client = new ImapFlow({ host: cfg.host, port: cfg.port || 993, secure: (cfg.port || 993) === 993, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
  client.on && client.on('error', () => {});
  await client.connect();
  let lock;
  try { lock = await client.getMailboxLock('INBOX'); return await fn(client); }
  finally { if (lock) lock.release(); try { await client.logout(); } catch (_) { /* already closed */ } }
}

/** New messages since lastUid (or the last 30 days on first sync), parsed. Also returns current flags for `knownUids`. */
async function fetchNew(cfg, { lastUid = 0, uidValidity = null, max = 50, knownUids = [] } = {}) {
  const { simpleParser } = load();
  return withInbox(cfg, async (client) => {
    const mb = client.mailbox || {}; const validity = String(mb.uidValidity || '');
    const reset = uidValidity && validity && uidValidity !== validity;       // the server renumbered its mailbox: start again
    const since = new Date(Date.now() - 30 * 86400000);
    let uids = await client.search(!lastUid || reset ? { since } : { uid: `${lastUid + 1}:*` }, { uid: true });
    uids = (uids || []).filter((u) => reset || u > lastUid).sort((a, b) => a - b).slice(-max);
    const messages = [];
    for (const uid of uids) {
      const m = await client.fetchOne(String(uid), { uid: true, flags: true, source: true }, { uid: true });
      if (!m || !m.source) continue;
      const p = await simpleParser(m.source);
      messages.push({ uid, flags: [...(m.flags || [])], parsed: p });
    }
    const flags = {};
    if (knownUids.length) { for await (const m of client.fetch(knownUids.join(','), { uid: true, flags: true }, { uid: true })) flags[m.uid] = [...(m.flags || [])]; }
    return { uidValidity: validity, messages, flags, reset: !!reset };
  });
}

const act = (cfg, fn) => withInbox(cfg, fn);
const setFlag = (cfg, uid, flag, on) => act(cfg, (c) => (on ? c.messageFlagsAdd(String(uid), [flag], { uid: true }) : c.messageFlagsRemove(String(uid), [flag], { uid: true })));
// Gmail's IMAP has no "Archive" folder and "delete" only removes the Inbox label, so for Gmail hosts archive = move to All Mail and delete = move to Trash
// (what the Gmail website does). Other servers: a folder called "Archive", and a real delete.
const isGmail = (cfg) => /(^|\.)(gmail|googlemail)\.com$/i.test(String(cfg.host || ''));
const moveToArchive = (cfg, uid) => act(cfg, (c) => c.messageMove(String(uid), isGmail(cfg) ? '[Gmail]/All Mail' : 'Archive', { uid: true }));
const remove = (cfg, uid) => act(cfg, (c) => (isGmail(cfg) ? c.messageMove(String(uid), '[Gmail]/Trash', { uid: true }) : c.messageDelete(String(uid), { uid: true })));

module.exports = { deriveHost, classify, fetchNew, setFlag, remove, moveToArchive, isGmail, _useLibsForTests };
