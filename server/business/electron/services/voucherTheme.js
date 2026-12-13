const { escapeHtml, buildLogoHtml } = require('./templateEngine');
const docLanguage = require('./documentLanguage');

/**
 * THE one look for every voucher the app prints: the ten on the Voucher Management page, the hotel / transport / visa /
 * flight / service vouchers inside Booking 360, and the receipt / payment vouchers on the Payments screens.
 * Simple and professional: white page, one accent colour, the agency's own logo from Settings at the top (a monogram
 * when no logo is set yet), plain tables, and the Settings signature / stamp images at the bottom when they exist.
 * No gradients, no watermark - it also prints cleanly on a black-and-white printer.
 */
const ACCENT = '#1E4FA3';   // the same blue as the default invoice template

const initials = (name) => String(name || 'TA').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || 'TA';

/** Left side of every voucher header: the logo image (or a monogram), the agency name and its contact lines. */
function brandHtml(settings = {}) {
  const e = escapeHtml;
  const logo = buildLogoHtml(settings);
  const mark = logo ? `<div class="vh-logo">${logo}</div>` : `<div class="vh-mono">${e(initials(settings.agency_name))}</div>`;
  const lines = [settings.agency_address, [settings.agency_phone && `Tel: ${settings.agency_phone}`, settings.agency_email].filter(Boolean).join('  |  '), settings.agency_website]
    .filter(Boolean).map((l) => `<div class="vh-line">${e(l)}</div>`).join('');
  return `<div class="vh-brand">${mark}<div class="vh-co"><div class="vh-name">${e(settings.agency_name || 'Travel Agency')}</div>${lines}</div></div>`;
}

/** Page CSS shared by every voucher. Also styles the older vouchers' markup (section-title, table.kv, notice, footer). */
function themeCss({ rtl = false, fontStack }) {
  const side = rtl ? 'right' : 'left';
  const other = rtl ? 'left' : 'right';
  return `
  @page { size: A4; margin: 11mm 14mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; font-family: ${fontStack}; color: #1F2937; font-size: 12.5px; line-height: 1.45; }
  @media screen { body { padding: 11mm 14mm; } }
  .vh { display: flex; justify-content: space-between; align-items: center; gap: 18px; padding-bottom: 12px; border-bottom: 2px solid ${ACCENT}; }
  .vh-brand { display: flex; align-items: center; gap: 14px; min-width: 0; flex: 1 1 auto; }
  .vh-logo img { display: block; }
  .vh-mono { width: 56px; height: 56px; border-radius: 50%; background: ${ACCENT}; color: #fff; font-weight: 800; font-size: 20px; display: flex; align-items: center; justify-content: center; flex: none; letter-spacing: 1px; }
  .vh-name { font-size: 18px; font-weight: 800; color: #111827; }
  .vh-line { font-size: 11px; color: #4B5563; margin-top: 1px; }
  .vh-title { text-align: ${other}; flex: 0 1 auto; max-width: 46%; }
  .vh-title h1 { margin: 0; font-size: 17px; line-height: 1.2; font-weight: 800; color: ${ACCENT}; letter-spacing: .4px; text-transform: uppercase; display: flex; align-items: center; gap: 8px; justify-content: flex-end; }
  .vh-title h1 svg { flex: none; }
  .vh-no { font-size: 12px; color: #4B5563; margin-top: 3px; }
  .meta { display: flex; margin-top: 10px; border: 1px solid #D1D5DB; border-radius: 6px; }
  .meta > div { flex: 1; padding: 7px 12px; border-${other}: 1px solid #D1D5DB; }
  .meta > div:last-child { border: 0; }
  .k { font-size: 9.5px; font-weight: 700; color: #6B7280; text-transform: uppercase; letter-spacing: .5px; }
  .v { font-size: 12.5px; font-weight: 600; color: #111827; margin-top: 1px; word-break: break-word; }
  .v.muted { color: #9CA3AF; font-weight: 400; }
  .chip { display: inline-block; margin-top: 1px; padding: 1px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; border: 1px solid currentColor; }
  .party { margin-top: 10px; padding: 8px 14px; border: 1px solid #D1D5DB; border-${side}: 4px solid ${ACCENT}; border-radius: 6px; background: #F9FAFB; }
  .party-n { font-size: 16px; font-weight: 800; color: #111827; margin-top: 1px; }
  .party-l { font-size: 11.5px; color: #4B5563; margin-top: 1px; }
  .sec { margin-top: 9px; page-break-inside: avoid; break-inside: avoid; }
  .sec-h, .section-title { font-size: 11.5px; font-weight: 800; color: ${ACCENT}; text-transform: uppercase; letter-spacing: .5px; padding-bottom: 4px; border-bottom: 1px solid #D1D5DB; margin: 14px 0 6px; }
  .sec .sec-h { margin: 0 0 0; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; border-${side}: 1px solid #E5E7EB; border-top: 1px solid #E5E7EB; }
  .cell { padding: 5px 10px; border-${other}: 1px solid #E5E7EB; border-bottom: 1px solid #E5E7EB; }
  .cell.wide { grid-column: 1 / -1; }
  .sec-b { padding: 8px 0; }
  .tbl { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  .tbl th { text-align: ${side}; background: #F3F4F6; color: #374151; font-size: 9.5px; text-transform: uppercase; letter-spacing: .4px; padding: 5px 10px; border: 1px solid #E5E7EB; }
  .tbl td { padding: 5px 10px; border: 1px solid #E5E7EB; }
  .tbl td.empty { color: #9CA3AF; text-align: center; padding: 10px; }
  table.kv { width: 100%; border-collapse: collapse; }
  table.kv td { padding: 6px 10px; border: 1px solid #E5E7EB; font-size: 12.5px; }
  table.kv td.label { width: 34%; background: #F9FAFB; font-weight: 600; color: #374151; }
  .amount { display: flex; justify-content: space-between; align-items: center; gap: 18px; margin-top: 10px; padding: 12px 16px; border: 1.5px solid ${ACCENT}; border-radius: 6px; page-break-inside: avoid; }
  .amt { font-size: 24px; font-weight: 800; color: ${ACCENT}; margin-top: 1px; }
  .words { max-width: 58%; font-size: 12px; font-weight: 600; }
  .notice { margin-top: 10px; padding: 8px 12px; border-${side}: 3px solid #9CA3AF; background: #F9FAFB; color: #4B5563; font-size: 11.5px; page-break-inside: avoid; }
  .sigs { display: flex; justify-content: space-between; align-items: flex-end; gap: 26px; margin-top: 20px; page-break-inside: avoid; }
  .sig { flex: 1; text-align: center; font-size: 11px; color: #4B5563; }
  .sig .line { border-top: 1px solid #6B7280; margin-top: 4px; padding-top: 4px; }
  .sig img.sg { display: block; margin: 0 auto; max-height: 46px; max-width: 140px; object-fit: contain; }
  .foot span:last-child { text-align: ${other}; }
  .stamp { flex: none; }
  .stamp img { display: block; max-height: 62px; max-width: 100px; object-fit: contain; }
  .foot, .footer { margin-top: 12px; padding-top: 8px; border-top: 1px solid #D1D5DB; display: flex; justify-content: space-between; gap: 12px; font-size: 10px; color: #6B7280; page-break-inside: avoid; }
  `;
}

/** Signature lines. The Settings signature image sits on the LAST line (the authorising person); the Settings stamp sits between the lines. */
function signaturesHtml(labels, settings = {}, lang = 'en') {
  if (!labels || !labels.length) return '';
  const L = (s) => docLanguage.label(docLanguage.normLang(lang), s);
  const sigImg = /^data:image\//.test(settings.signature || '') ? `<img class="sg" src="${settings.signature}" alt="" />` : '';
  const stamp = /^data:image\//.test(settings.stamp || '') ? `<div class="stamp"><img src="${settings.stamp}" alt="" /></div>` : '';
  // The agency's signature goes on the agency's own line (the last one that is not the customer's or the supplier's).
  let own = labels.length - 1;
  for (let i = labels.length - 1; i >= 0; i--) { if (!/customer|supplier/i.test(labels[i])) { own = i; break; } }
  const cells = labels.map((x, i) => `<div class="sig">${i === own ? sigImg : ''}<div class="line">${escapeHtml(L(x))}</div></div>`);
  if (stamp && cells.length > 1) cells.splice(own, 0, stamp); else if (stamp) cells.push(stamp);
  return `<div class="sigs">${cells.join('')}</div>`;
}

module.exports = { ACCENT, brandHtml, themeCss, signaturesHtml };
