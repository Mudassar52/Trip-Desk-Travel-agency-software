/**
 * Input checks shared by every email service (Email project, Phase 1).
 * Pure functions, no database: easy to test and safe to call from anywhere in the main process.
 */
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** True for a single, plain address (no display name, no CR/LF, sane length). */
function isValidEmail(value) {
  const v = String(value == null ? '' : value).trim();
  return v.length > 0 && v.length <= 254 && !/[\r\n]/.test(v) && EMAIL_RE.test(v);
}

/** "a@x.com, b@y.com; c@z.com" -> { valid: [...], invalid: [...] } (lower-cased, de-duplicated, order kept). */
function parseAddressList(value) {
  const parts = Array.isArray(value) ? value : String(value == null ? '' : value).split(/[,;\n]+/);
  const valid = []; const invalid = []; const seen = new Set();
  for (const raw of parts) {
    const a = String(raw).trim();
    if (!a) continue;
    if (!isValidEmail(a)) { invalid.push(a); continue; }
    const k = a.toLowerCase();
    if (!seen.has(k)) { seen.add(k); valid.push(k); }
  }
  return { valid, invalid };
}

/** Headers must never contain line breaks (header injection). Returns the trimmed text or throws. */
function safeHeader(value, label) {
  const v = String(value == null ? '' : value).trim();
  if (/[\r\n]/.test(v)) throw new Error(`${label} must be on one line.`);
  return v;
}

/**
 * Removes what must never reach a recipient's mail client from an HTML body: script/style/iframe/object/embed/form tags,
 * on* event attributes, javascript: / data:text/html URLs. Allows ordinary formatting, links, images (https / cid / data:image).
 * This is a conservative regex sanitiser for OUR OWN composed mail (templates, AI text, the editor), not a general HTML parser.
 */
function sanitizeHtml(html) {
  let h = String(html == null ? '' : html);
  h = h.replace(/<!--[\s\S]*?-->/g, '');
  // Drop dangerous elements together with their content, then any stray opening/closing tag of them.
  h = h.replace(/<\s*(script|style|iframe|object|embed|form|link|meta|base|applet|svg|math|template|noscript)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  h = h.replace(/<\s*\/?\s*(script|style|iframe|object|embed|form|link|meta|base|applet|svg|math|template|noscript|input|button|textarea|select)\b[^>]*>/gi, '');
  // Event handlers (quoted, single-quoted or bare), also when separated by "/" or newlines instead of spaces.
  h = h.replace(/[\s/]+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  // Dangerous URL schemes in href/src/action, tolerating leading blanks, entities and control characters inside the scheme.
  h = h.replace(/\s(href|src|xlink:href|action|formaction|background|poster)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (m, attr, _all, dq, sq, bare) => {
    const val = String(dq != null ? dq : sq != null ? sq : bare).replace(/&#x?[0-9a-f]+;?/gi, '').replace(/[\u0000-\u0020]/g, '').toLowerCase();
    return /^(javascript|vbscript|data:text\/html|data:application)/.test(val) ? ` ${attr}="#"` : m;
  });
  return h;
}

/** Plain-text twin of an HTML body (every HTML mail should also carry one: better deliverability and accessibility). */
function htmlToText(html) {
  return String(html == null ? '' : html)
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/(p|div|tr|h[1-6]|li)\s*>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Valid IANA timezone name? (Asia/Karachi, UTC, Asia/Riyadh ...) */
function isValidTimezone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: String(tz) }); return !!tz; } catch (_) { return false; }
}

module.exports = { isValidEmail, parseAddressList, safeHeader, sanitizeHtml, htmlToText, isValidTimezone };
