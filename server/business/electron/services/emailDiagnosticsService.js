const settings = require('./emailSettingsService');

/**
 * "Why can't it connect?" (Email project). Runs the same kind of connections the mail library makes, one step at a time, from the application itself
 * (so it sees exactly what the application sees: same computer, same firewall, same antivirus), and explains the result in plain words.
 *   1 internet reachable at all?   2 does the mail server's name resolve?   3 can a TCP connection be made on the configured port / 465 / 587?
 *   4 on 465: does the TLS handshake succeed with a trusted certificate? (an antivirus "mail shield" replaces the certificate and breaks sending)
 *   5 on 587: does the server greet us (220)?
 * Nothing is sent and no password is used.
 */
const TIMEOUT_MS = 8000;
let mods = null;
function _useModulesForTests(m) { mods = m; }
const m = () => mods || { dns: require('dns'), net: require('net'), tls: require('tls') };

const timed = async (fn) => { const t = Date.now(); try { return { ...(await fn()), ms: Date.now() - t }; } catch (e) { return { ok: false, detail: e.message || String(e), code: e.code, ms: Date.now() - t }; } };

function tcp(host, port) {
  const { net } = m();
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port }); const done = (err) => { s.destroy(); err ? reject(err) : resolve({ ok: true, detail: 'connected' }); };
    s.setTimeout(TIMEOUT_MS, () => done(Object.assign(new Error(`no answer within ${TIMEOUT_MS / 1000} seconds`), { code: 'ETIMEDOUT' })));
    s.once('connect', () => done()); s.once('error', done);
  });
}
function tlsCheck(host, port) {
  const { tls } = m();
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host, port, servername: host, rejectUnauthorized: false });
    const fail = (err) => { s.destroy(); reject(err); };
    s.setTimeout(TIMEOUT_MS, () => fail(Object.assign(new Error(`no TLS answer within ${TIMEOUT_MS / 1000} seconds`), { code: 'ETIMEDOUT' })));
    s.once('error', fail);
    s.once('secureConnect', () => {
      const ok = s.authorized; const why = s.authorizationError; const issuer = s.getPeerCertificate && s.getPeerCertificate() && s.getPeerCertificate().issuer;
      s.destroy();
      resolve(ok ? { ok: true, detail: 'secure connection with a trusted certificate' } : { ok: false, code: 'CERT', detail: `the server's certificate is not trusted (${why}${issuer && issuer.O ? `, issued by ${issuer.O}` : ''})` });
    });
  });
}
function greeting(host, port) {
  const { net } = m();
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port }); const fail = (err) => { s.destroy(); reject(err); };
    s.setTimeout(TIMEOUT_MS, () => fail(Object.assign(new Error(`no greeting within ${TIMEOUT_MS / 1000} seconds`), { code: 'ETIMEDOUT' })));
    s.once('error', fail);
    s.once('data', (d) => { const line = String(d).split(/\r?\n/)[0]; s.destroy(); /^220/.test(line) ? resolve({ ok: true, detail: `server greeted us: ${line.slice(0, 60)}` }) : resolve({ ok: false, detail: `unexpected answer: ${line.slice(0, 60)}` }); });
  });
}

/** Gmail script / Gmail (Google sign-in) send over HTTPS (port 443): check the web address, not the mail ports. */
async function diagnoseHttps(account) {
  const host = account.provider_type === 'gmail_script' ? 'script.google.com' : 'gmail.googleapis.com';
  const steps = []; const add = (name, r) => steps.push({ name, ...r }); const { dns } = m();
  add('Internet connection', await timed(async () => { await tcp('1.1.1.1', 443); return { ok: true, detail: 'reachable' }; }));
  add(`Name lookup: ${host}`, await timed(async () => { const a = await dns.promises.lookup(host, { all: true }); return { ok: a.length > 0, detail: a.map((x) => x.address).join(', ') }; }));
  if (steps[1].ok) { add(`Connect to ${host}:443`, await timed(() => tcp(host, 443))); if (steps[2].ok) add('Secure handshake on port 443', await timed(() => tlsCheck(host, 443))); }
  const bad = steps.find((x) => !x.ok); const advice = [];
  if (!bad) advice.push(`The web path to ${host} is fine (no mail port is needed). Press \"Test Connection\" to check the script itself.`);
  else if (bad.name === 'Internet connection') advice.push('This computer has no working internet connection (or it is blocked for this application).');
  else if (/Name lookup/.test(bad.name)) advice.push(`The name \"${host}\" cannot be looked up. Check the computer's DNS / internet.`);
  else if (/Secure handshake/.test(bad.name)) advice.push('A connection is possible, but the secure certificate is not trusted. An antivirus \"HTTPS scanning\" feature is probably interfering.');
  else advice.push(`Port 443 to ${host} is blocked on this computer or network (firewall, antivirus or proxy).`);
  return { host, configuredPort: 443, steps, advice, suggest: null, ok: !bad };
}

async function diagnose(id) {
  const account = settings.getAccountForSending(id);
  if (account && (account.provider_type === 'gmail_script' || account.provider_type === 'gmail_oauth')) return diagnoseHttps(account);
  const host = (account && account.smtp_host) || 'smtp.gmail.com';
  const steps = []; const add = (name, r) => steps.push({ name, ...r });
  const { dns } = m();

  add('Internet connection', await timed(async () => { await tcp('1.1.1.1', 443); return { ok: true, detail: 'reachable' }; }));
  const internetOk = steps[0].ok;
  add(`Name lookup: ${host}`, await timed(async () => { const a = await dns.promises.lookup(host, { all: true }); return { ok: a.length > 0, detail: a.map((x) => x.address).join(', ') }; }));
  const dnsOk = steps[1].ok;

  const ports = [...new Set([Number(account && account.smtp_port) || 465, 465, 587])]; const results = {};
  if (dnsOk) {
    for (const p of ports) {
      const r = await timed(() => tcp(host, p)); results[p] = r.ok; add(`Connect to ${host}:${p}`, r);
      if (r.ok && p === 465) { const t = await timed(() => tlsCheck(host, p)); results['465tls'] = t.ok; add(`Secure handshake on port 465`, t); }
      if (r.ok && p === 587) { const g = await timed(() => greeting(host, p)); results['587hello'] = g.ok; add(`Server greeting on port 587`, g); }
    }
  }

  const advice = []; let suggest = null;
  const cfgPort = Number(account && account.smtp_port) || 465;
  if (!internetOk) advice.push('This computer has no working internet connection (or it is blocked for this application). Check the connection, a VPN or proxy, then try again.');
  else if (!dnsOk) advice.push(`The name "${host}" cannot be looked up. Check the SMTP Host spelling in Email Settings, and the computer's DNS / internet.`);
  else if (!results[465] && !results[587]) advice.push(`The internet works, but BOTH mail ports (465 and 587) are blocked on the way to ${host}. This is almost always the Windows Firewall, an antivirus / "email shield" (Kaspersky, ESET, Avast, Bitdefender...), a company network, or the internet provider. Try: (1) allow "electron.exe" / "node.exe" in Windows Defender Firewall and in the antivirus, (2) switch the antivirus's email scanning off for a test, (3) test on a phone hotspot - if it works there, your internet provider or router is blocking mail ports.`);
  else {
    if (results[465] === false && results[587]) { advice.push('Port 465 is blocked on this network but port 587 works. Use port 587 with STARTTLS.'); suggest = { smtp_port: 587, encryption: 'starttls' }; }
    if (results[587] === false && results[465] && cfgPort === 587) { advice.push('Port 587 is blocked but port 465 works. Use port 465 with SSL / TLS.'); suggest = { smtp_port: 465, encryption: 'ssl' }; }
    if (results[465] && results['465tls'] === false) advice.push('A connection is possible, but the secure certificate is not trusted. An antivirus "HTTPS / email scanning" feature is probably replacing the certificate. Turn that scanning off for mail (or add an exception) and try again.');
    if (results[587] && results['587hello'] === false) advice.push('Port 587 connects but the server does not greet us as a mail server. A firewall or antivirus is interfering with mail traffic.');
    if (!suggest && !advice.length) advice.push(`The network path to ${host} is fine. If sending still fails, the problem is the login: for Gmail use an App Password (2-Step Verification must be on).`);
  }
  return { host, configuredPort: cfgPort, steps, advice, suggest, ok: advice.length === 1 && /network path .* is fine/.test(advice[0]) };
}

/** Are the optional Inbox libraries really loadable? Reports the real reason when not (a bare "not installed" hides the cause). */
function libraryStatus() {
  const out = {};
  for (const name of ['imapflow', 'mailparser', 'nodemailer']) {
    try { const v = require(`${name}/package.json`).version; require(name); out[name] = { ok: true, version: v }; }
    catch (e) { out[name] = { ok: false, error: `${e.code || 'ERROR'}: ${String(e.message).split('\n')[0]}` }; }
  }
  return out;
}

module.exports = { diagnose, libraryStatus, _useModulesForTests };
