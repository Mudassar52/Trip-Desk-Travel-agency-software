const { escapeHtml } = require('./templateEngine');
const docLanguage = require('./documentLanguage');
const { brandHtml, themeCss, signaturesHtml } = require('./voucherTheme');

/**
 * Premium A4 design used by the Voucher Management page (all 10 voucher types).
 * It is its own small template - deliberately NOT the invoice template engine and NOT the older plain voucher shell in
 * voucherService.js - so nothing printed from the invoice or from Booking 360 can ever change because of this file.
 * Everything is inline (SVG icons, CSS): the PDF / print window has no network and no scripts.
 */

// Lucide-style 24x24 stroke icons, drawn inline so they print.
const ICON = {
  kaaba: '<path d="M4 8l8-4 8 4v10l-8 4-8-4z"/><path d="M4 8l8 4 8-4"/><path d="M12 12v10"/><path d="M4 11.2l8 4 8-4" opacity=".5"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/><path d="M19 3v4M17 5h4"/>',
  plane: '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
  bed: '<path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/>',
  car: '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
  filecheck: '<path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><path d="M14 2v6h6"/><path d="m9 15 2 2 4-4"/>',
  receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 17.5v-11"/>',
  wallet: '<path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4Z"/>',
  book: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9"/><path d="M16 3.1a4 4 0 0 1 0 7.8"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  pin: '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  hash: '<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  building: '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M9 22v-4h6v4M8 6h.01M12 6h.01M16 6h.01M8 10h.01M12 10h.01M16 10h.01M8 14h.01M12 14h.01M16 14h.01"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.7 8.9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  scale: '<path d="M12 3v18M5 7h14M5 7l-3 8a3.5 3.5 0 0 0 6 0Zm14 0-3 8a3.5 3.5 0 0 0 6 0Z"/>',
  note: '<path d="M15 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M15 3v5h5M8 13h8M8 17h5"/>'
};

const svg = (name, size = 16, extra = '') => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ${extra}>${ICON[name] || ICON.info}</svg>`;

/** The ten voucher types: what each is called, its colour, its icon and what it is for (English + Urdu). */
const VOUCHER_TYPES = [
  { key: 'umrah', label: 'Umrah Booking Voucher', short: 'Umrah', icon: 'kaaba', accent: '#0F8F6B', module: 'umrah', group: 'Booking',
    desc: 'Full Umrah booking: passengers, package, dates and booking number.', descUr: 'عمرہ پیکج کی مکمل بکنگ، مسافر، پیکج، تاریخ اور بکنگ نمبر۔', titleUr: 'عمرہ بکنگ واؤچر' },
  { key: 'hajj', label: 'Hajj Booking Voucher', short: 'Hajj', icon: 'moon', accent: '#A16207', module: 'hajj', group: 'Booking',
    desc: 'Hajj package, pilgrim details, group, departure and return dates.', descUr: 'حج پیکج، حاجی کی تفصیلات، گروپ، روانگی اور واپسی کی تاریخ۔', titleUr: 'حج بکنگ واؤچر' },
  { key: 'flight', label: 'Flight Voucher', short: 'Flight', icon: 'plane', accent: '#1D6FE0', module: 'flights', group: 'Travel',
    desc: 'Airline, PNR, ticket number, flight number, route and departure time.', descUr: 'Airline، PNR، Ticket Number، Flight Number، From، To اور Departure Time۔', titleUr: 'فلائٹ واؤچر' },
  { key: 'hotel', label: 'Hotel Accommodation Voucher', short: 'Hotel', icon: 'bed', accent: '#7C3AED', module: 'hotels', group: 'Travel',
    desc: 'Hotel, Makkah or Madinah, check-in, check-out, room type and guests.', descUr: 'ہوٹل کا نام، مکہ یا مدینہ، Check-in، Check-out، Room Type اور Guests۔', titleUr: 'ہوٹل رہائش واؤچر' },
  { key: 'transport', label: 'Transport Voucher', short: 'Transport', icon: 'car', accent: '#0E7490', module: 'transportation', group: 'Travel',
    desc: 'Vehicle, driver, pickup and drop location, date and time.', descUr: 'گاڑی، ڈرائیور، Pickup Location، Drop Location، تاریخ اور وقت۔', titleUr: 'ٹرانسپورٹ واؤچر' },
  { key: 'visa', label: 'Visa Processing Voucher', short: 'Visa', icon: 'filecheck', accent: '#C2410C', module: 'visa', group: 'Travel',
    desc: 'Passenger, passport number, visa type, application number and status.', descUr: 'Passenger، Passport Number، Visa Type، Application Number اور Status۔', titleUr: 'ویزا پروسیسنگ واؤچر' },
  { key: 'receipt', label: 'Receipt Voucher', short: 'Receipt', icon: 'receipt', accent: '#15803D', module: 'payments', group: 'Accounts',
    desc: 'Money received from a customer, payment method and reference number.', descUr: 'کسٹمر سے وصول ہونے والی رقم، Payment Method اور Reference Number۔', titleUr: 'رسید واؤچر' },
  { key: 'payment', label: 'Payment Voucher', short: 'Payment', icon: 'wallet', accent: '#BE123C', module: 'supplier_payments', group: 'Accounts',
    desc: 'Payment made by the company to a supplier, hotel, airline or anyone else.', descUr: 'کمپنی کی طرف سے Supplier، Hotel، Airline یا کسی دوسرے شخص کو ادائیگی۔', titleUr: 'ادائیگی کا واؤچر' },
  { key: 'journal', label: 'Journal Voucher', short: 'Journal', icon: 'book', accent: '#475569', module: 'accounting', group: 'Accounts',
    desc: 'Accounting entries that do not involve a direct cash or bank payment.', descUr: 'ایسی Accounting Entries جن میں Cash یا Bank کی براہ راست ادائیگی شامل نہ ہو۔', titleUr: 'جرنل واؤچر' },
  { key: 'refund', label: 'Refund Voucher', short: 'Refund', icon: 'undo', accent: '#D97706', module: 'refunds', group: 'Accounts',
    desc: 'Money returned to a customer: reason, date and refund reference.', descUr: 'کسٹمر کو واپس کی گئی رقم، وجہ، تاریخ اور Refund Reference۔', titleUr: 'واپسی کا واؤچر' }
];
const TYPE_BY_KEY = Object.fromEntries(VOUCHER_TYPES.map((t) => [t.key, t]));

const present = (rows) => rows.filter(([, v]) => v !== null && v !== undefined && v !== '');

/**
 * spec = {
 *   type: key, number, date, status, statusTone ('ok'|'warn'|'bad'|'neutral'), reference: [label, value],
 *   party: { label, name, lines: [..] },            // the "issued to" box
 *   sections: [{ title, rows: [[label, value]] } | { title, table: { head, rows, align, totalRow, empty } } | { title, html }],
 *   amount: { label, value, words }, notice, signatures: [labels], settings, lang
 * }
 * The look comes from voucherTheme.js (shared with the vouchers inside Booking 360 and on the Payments screens).
 */
function renderVoucher(spec) {
  const t = TYPE_BY_KEY[spec.type];
  const lang = docLanguage.normLang(spec.lang);
  const rtl = lang === 'ur';
  const L = (s) => docLanguage.label(lang, s);
  const e = escapeHtml;
  const s = spec.settings || {};
  const title = lang === 'ur' ? t.titleUr : lang === 'both' ? `${t.label} / ${t.titleUr}` : t.label;
  const fontStack = lang === 'en' ? "'Segoe UI', 'Inter', Arial, sans-serif" : docLanguage.URDU_FONTS;
  const tone = { ok: '#166534', warn: '#92400E', bad: '#991B1B', neutral: '#374151' }[spec.statusTone || 'neutral'];

  const sectionHtml = (sec) => {
    const head = `<div class="sec-h">${e(L(sec.title))}</div>`;
    if (sec.html) return `<div class="sec">${head}<div class="sec-b">${sec.html}</div></div>`;
    if (sec.table) {
      const al = sec.table.align || [];
      const st = (i) => (al[i] === 'right' ? ` style="text-align:${rtl ? 'left' : 'right'}"` : '');
      const th = sec.table.head.map((h, i) => `<th${st(i)}>${e(L(h))}</th>`).join('');
      const last = sec.table.rows.length - 1;
      const body = sec.table.rows.length
        ? sec.table.rows.map((r, ri) => `<tr${sec.table.totalRow && ri === last ? ' style="font-weight:800;background:#F9FAFB"' : ''}>${r.map((c, i) => `<td${st(i)}>${e(c === null || c === undefined || c === '' ? '—' : c)}</td>`).join('')}</tr>`).join('')
        : `<tr><td colspan="${sec.table.head.length}" class="empty">${e(sec.table.empty || 'Nothing recorded.')}</td></tr>`;
      return `<div class="sec">${head}<table class="tbl" style="margin-top:6px"><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`;
    }
    const cells = present(sec.rows || []).map(([k, v]) => `<div class="cell${sec.wide && sec.wide.includes(k) ? ' wide' : ''}"><div class="k">${e(L(k))}</div><div class="v">${e(v)}</div></div>`).join('');
    return `<div class="sec">${head}<div class="grid" style="margin-top:6px">${cells || '<div class="cell wide"><div class="v muted">—</div></div>'}</div></div>`;
  };

  const party = spec.party ? `
    <div class="party"><div class="k">${e(L(spec.party.label))}</div><div class="party-n">${e(spec.party.name || '—')}</div>
      ${(spec.party.lines || []).filter(Boolean).map((l) => `<div class="party-l">${e(l)}</div>`).join('')}</div>` : '';

  const amount = spec.amount ? `
    <div class="amount"><div><div class="k">${e(L(spec.amount.label))}</div><div class="amt">${e(spec.amount.value)}</div></div>
      ${spec.amount.words ? `<div class="words"><div class="k">${e(L('Amount in Words'))}</div><div>${e(spec.amount.words)}</div></div>` : ''}</div>` : '';

  const contact = [s.agency_address, s.agency_phone && `Tel: ${s.agency_phone}`, s.agency_email].filter(Boolean).map((x) => e(x)).join('  |  ');

  return `<!DOCTYPE html><html${rtl ? ' dir="rtl" lang="ur"' : ''}><head><meta charset="utf-8" /><title>${e(title)}</title>
<style>${themeCss({ rtl, fontStack })}</style></head><body>
  <div class="vh">
    ${brandHtml(s)}
    <div class="vh-title"><h1>${svg(t.icon, 20)}<span>${e(title)}</span></h1><div class="vh-no">${e(spec.number)}</div></div>
  </div>
  <div class="meta">
    <div><div class="k">${e(L('Voucher No.'))}</div><div class="v">${e(spec.number)}</div></div>
    <div><div class="k">${e(L('Date'))}</div><div class="v">${e(spec.date || '—')}</div></div>
    ${spec.reference ? `<div><div class="k">${e(L(spec.reference[0]))}</div><div class="v">${e(spec.reference[1])}</div></div>` : ''}
    ${spec.status ? `<div><div class="k">${e(L('Status'))}</div><span class="chip" style="color:${tone}">${e(spec.status)}</span></div>` : ''}
  </div>
  ${party}
  ${(spec.sections || []).map(sectionHtml).join('')}
  ${amount}
  ${spec.notice ? `<div class="notice">${e(spec.notice)}</div>` : ''}
  ${signaturesHtml(spec.signatures, s, lang)}
  <div class="foot"><span>${e(L('Generated on'))} ${new Date().toISOString().slice(0, 10)} &bull; ${e(L('This is a computer-generated document.'))}</span><span>${contact}</span></div>
</body></html>`;
}

module.exports = { VOUCHER_TYPES, TYPE_BY_KEY, renderVoucher, ICON, svg, present };
