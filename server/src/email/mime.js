const crypto = require('crypto');
/** Builds one RFC 822 message. The important protection is header injection: any CR/LF in an address, name or subject is refused, so a customer name can never add a Bcc header. */
const ADDR = /^[^\s@<>",;()\[\]\\]+@[^\s@<>",;()\[\]\\]+\.[^\s@<>",;()\[\]\\]{2,}$/;
const bad = (m) => Object.assign(new Error(m), { code: 'VALIDATION' });
function addr(a) { const s = String(a || '').trim(); if (/[\r\n]/.test(s) || !ADDR.test(s) || s.length > 254) throw bad(`"${String(a).slice(0, 60).replace(/[\r\n]/g, ' ')}" is not a valid email address.`); return s; }
function word(text) { const s = String(text); if (/[\r\n\u0000]/.test(s)) throw bad('Header text cannot contain line breaks.'); if (/^[\x20-\x7e]*$/.test(s)) return s;
  const parts = []; let cur = ''; for (const ch of s) { if (Buffer.byteLength(cur + ch) > 42) { parts.push(cur); cur = ''; } cur += ch; } if (cur) parts.push(cur); return parts.map((p) => `=?UTF-8?B?${Buffer.from(p).toString('base64')}?=`).join('\r\n '); }
const display = (name, email) => (name ? `${/^[\x20-\x7e]*$/.test(name) ? `"${String(name).replace(/(["\\])/g, '\\$1')}"` : word(name)} <${addr(email)}>` : addr(email));
const wrap = (buf) => Buffer.from(buf).toString('base64').replace(/(.{76})/g, '$1\r\n');
function build({ from, to, cc = [], bcc = [], subject, html, text, attachments = [], includeBcc = true, date = new Date(), messageId }) {
  if (!to || !to.length) throw bad('At least one recipient is required.');
  const h = [`From: ${display(from.name, from.email)}`, `To: ${to.map(addr).join(', ')}`]; if (cc.length) h.push(`Cc: ${cc.map(addr).join(', ')}`); if (includeBcc && bcc.length) h.push(`Bcc: ${bcc.map(addr).join(', ')}`);
  h.push(`Subject: ${word(subject)}`, `Date: ${date.toUTCString()}`, `Message-ID: <${messageId || crypto.randomUUID()}@${String(from.email).split('@')[1]}>`, 'MIME-Version: 1.0');
  const alt = () => { const b = `alt_${crypto.randomBytes(12).toString('hex')}`; const parts = [];
    if (text) parts.push(`--${b}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(Buffer.from(text, 'utf8'))}`);
    if (html) parts.push(`--${b}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(Buffer.from(html, 'utf8'))}`);
    return { type: `multipart/alternative; boundary="${b}"`, body: `${parts.join('\r\n')}\r\n--${b}--` }; };
  const body = html && text ? alt() : { type: `${html ? 'text/html' : 'text/plain'}; charset=UTF-8`, body: null, single: wrap(Buffer.from(html || text || '', 'utf8')) };
  if (!attachments.length) {
    if (body.single !== undefined) return Buffer.from(`${h.join('\r\n')}\r\nContent-Type: ${body.type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${body.single}\r\n`);
    return Buffer.from(`${h.join('\r\n')}\r\nContent-Type: ${body.type}\r\n\r\n${body.body}\r\n`);
  }
  const mb = `mix_${crypto.randomBytes(12).toString('hex')}`; const first = body.single !== undefined ? `Content-Type: ${body.type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${body.single}` : `Content-Type: ${body.type}\r\n\r\n${body.body}`;
  const files = attachments.map((a) => { const n = word(a.name).replace(/"/g, ''); return `--${mb}\r\nContent-Type: ${a.mime}; name="${n}"\r\nContent-Disposition: attachment; filename="${n}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(a.buffer)}`; });
  return Buffer.from(`${h.join('\r\n')}\r\nContent-Type: multipart/mixed; boundary="${mb}"\r\n\r\n--${mb}\r\n${first}\r\n${files.join('\r\n')}\r\n--${mb}--\r\n`);
}
module.exports = { build, addr, word, ADDR };
