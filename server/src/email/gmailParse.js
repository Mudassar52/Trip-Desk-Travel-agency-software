/** Decodes Gmail API `format=full` messages (same logic the desktop Inbox uses). Pure functions. */
const header = (headers, name) => { const h = (headers || []).find((x) => String(x.name).toLowerCase() === name.toLowerCase()); return h ? String(h.value) : ''; };
function decodeBody(data, contentType) { if (!data) return ''; const buf = Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64'); const cs = /charset="?([\w-]+)"?/i.exec(contentType || ''); try { return new TextDecoder(cs ? cs[1] : 'utf-8').decode(buf); } catch (_) { return buf.toString('utf8'); } }
function decodeWords(s) { return String(s).replace(/=\?([\w-]+)\?([bBqQ])\?([^?]*)\?=/g, (m, cs, enc, txt) => { try { const buf = enc.toLowerCase() === 'b' ? Buffer.from(txt, 'base64') : Buffer.from(txt.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (x, h) => String.fromCharCode(parseInt(h, 16))), 'latin1'); return new TextDecoder(cs).decode(buf); } catch (_) { return m; } }); }
function parseAddress(v) { const s = decodeWords(v || '').trim(); const m = /^(.*?)<([^>]+)>/.exec(s); return m ? { name: m[1].replace(/^["'\s]+|["'\s]+$/g, ''), email: m[2].trim().toLowerCase() } : { name: '', email: s.replace(/[<>"]/g, '').trim().toLowerCase() }; }
function walk(part, out) {
  if (!part) return; const mime = String(part.mimeType || '').toLowerCase(); const ctype = header(part.headers, 'Content-Type');
  if (part.filename && part.body && (part.body.attachmentId || part.body.size)) out.attachments.push({ file_name: part.filename, mime_type: mime, size_bytes: part.body.size || 0 });
  else if (mime === 'text/plain' && part.body && part.body.data) out.text += decodeBody(part.body.data, ctype);
  for (const p of part.parts || []) walk(p, out);
}
/** -> the fields stored in email_inbox (plain text only: remote HTML is never stored or rendered by the server). */
function parseMessage(m) {
  const h = (m.payload && m.payload.headers) || []; const out = { text: '', attachments: [] }; walk(m.payload, out); const from = parseAddress(header(h, 'From')); const labels = m.labelIds || [];
  return { providerId: m.id, threadId: m.threadId || null, fromName: from.name, fromEmail: from.email, to: decodeWords(header(h, 'To')), subject: decodeWords(header(h, 'Subject')), snippet: m.snippet || '', bodyText: out.text.slice(0, 100000), attachments: out.attachments, receivedAt: new Date(Number(m.internalDate) || Date.now()).toISOString(), isRead: !labels.includes('UNREAD') };
}
module.exports = { parseMessage, parseAddress, decodeWords };
