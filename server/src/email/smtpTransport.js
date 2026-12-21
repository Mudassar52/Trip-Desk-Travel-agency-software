/** SMTP for the central server. The server only connects to public mail servers on mail ports, and it dials the address it checked. */
const dns = require('dns');
const net = require('net');

const PORTS = new Set([25, 465, 587, 2525]);
const V4 = [[0, 8], [10 << 24, 8], [100 << 24 | 64 << 16, 10], [127 << 24, 8], [169 << 24 | 254 << 16, 16], [172 << 24 | 16 << 16, 12], [192 << 24, 24], [192 << 24 | 168 << 16, 16], [198 << 24 | 18 << 16, 15], [224 << 24, 4]];
const v4int = (ip) => ip.split('.').reduce((n, o) => (n << 8 | Number(o)) >>> 0, 0);

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) { const n = v4int(ip); return V4.some(([base, bits]) => (n >>> (32 - bits)) === ((base >>> 0) >>> (32 - bits))); }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:') && net.isIPv4(v.slice(7))) return isPrivateIp(v.slice(7));
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}

/** Plain-language reason for a failed connection test. */
function friendly(e, host, port) {
  const t = `${e.code || ''} ${e.responseCode || ''} ${e.message || ''}`;
  if (/EAUTH|535|534|Invalid login|credentials/i.test(t)) return 'The mail server refused the user name or password. Use the full email address and the mailbox password.';
  if (/ENOTFOUND|EAI_AGAIN/i.test(t)) return `The mail server name "${host}" was not found. Check the host.`;
  if (/CERT|SELF.SIGNED|hostname/i.test(t)) return 'The mail server certificate could not be trusted. Check the host name.';
  if (/ETIMEDOUT|ECONNREFUSED|ECONNRESET|ESOCKET|ECONNECTION|EHOSTUNREACH|Greeting never received/i.test(t)) return `Could not connect to ${host} on port ${port}. This server may block mail ports (Render Free blocks 25, 465 and 587), or the port is wrong. Try the other port, or host the server where SMTP is allowed.`;
  return `The mail server said no: ${String(e.message || 'unknown error').slice(0, 160)}`;
}

function createSmtp({ nodemailer, lookup = (h) => dns.promises.lookup(h, { all: true }) }) {
  async function open(smtp) {
    const host = String(smtp.host || '').trim().toLowerCase(); const port = Number(smtp.port);
    const fail = (m) => Object.assign(new Error(m), { code: 'EBLOCKED' });
    if (!PORTS.has(port)) throw fail('Use a mail port: 465, 587, 25 or 2525.');
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw fail('That mail server address is not allowed.');
    const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host);
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw fail('That mail server address is not allowed.');
    return nodemailer.createTransport({
      host: addrs[0].address, port, secure: !!smtp.secure, requireTLS: !smtp.secure, tls: { servername: host },
      auth: { user: smtp.username, pass: smtp.password }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
    });
  }
  return {
    send: async (smtp, raw, envelope) => (await open(smtp)).sendMail({ envelope, raw }),
    verify: async (smtp) => { try { await (await open(smtp)).verify(); } catch (e) { throw new Error(e.code === 'EBLOCKED' ? e.message : friendly(e, smtp.host, smtp.port)); } },
  };
}
module.exports = { createSmtp, isPrivateIp, friendly };
