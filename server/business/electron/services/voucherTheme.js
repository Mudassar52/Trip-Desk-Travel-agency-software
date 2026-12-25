const { escapeHtml, buildLogoHtml } = require('./templateEngine');
const docLanguage = require('./documentLanguage');

// Shared A4 stationery for the voucher centre, payments and booking screens.
const ACCENT = '#171717';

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
  return `
  @page {size:A4;margin:12mm 14mm}
  *{box-sizing:border-box}
  body{margin:0;color:#171717;background:#fff;font-family:${fontStack};font-size:12.5px;line-height:${rtl?1.9:1.45};font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
  body.bilingual{line-height:1.85}
  @media screen{body{max-width:210mm;margin:auto;padding:12mm 14mm}}
  .vh{display:flex;direction:ltr;align-items:center;justify-content:space-between;gap:16px;padding:2px 0 14px;margin-bottom:14px;border-bottom:1.5px solid #222;break-after:avoid}
  .vh-brand{display:flex;align-items:center;text-align:left;gap:12px;min-width:0;flex:1}
  .vh-logo{max-width:30%}.vh-logo img{display:block;max-height:64px;max-width:100%;object-fit:contain}
  .vh-mono{font:700 18px Arial,sans-serif;width:46px;height:46px;flex:none;border:1px solid #333;display:grid;place-items:center}
  .vh-co,.vh-title,.sig,.foot span{min-width:0}
  .vh-name,.party-n{font-weight:700;font-size:17px}
  .vh-line,.party-l{font-size:11.5px;unicode-bidi:plaintext}
  .vh-title{max-width:44%;text-align:right;direction:${rtl?'rtl':'ltr'}}
  h1{margin:0;font-size:20px;line-height:1.65}
  table{border-collapse:collapse;width:100%;font:inherit;direction:${rtl?'rtl':'ltr'}}
  th,td{padding:6px 10px;text-align:start;vertical-align:middle;border:1px solid #a6a6a6}
  th,td.label{font-weight:600;background:#f5f5f5;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  tr,.amount,.sigs,.foot,.footer,.notice,.meta{break-inside:avoid}
  thead{display:table-header-group}thead tr{break-after:avoid}
  .kv{table-layout:fixed}.kv th,.kv .label{width:31%;text-align:${rtl?'right':'left'}}
  .kv td:not(.label){text-align:left}.kv td bdi{white-space:pre-line}
  .meta{table-layout:fixed;margin-bottom:10px}.meta th,.meta td{text-align:center}
  .meta th{font-size:11px}.meta td{font-weight:600}
  .sec,.section-title,.amount{margin-top:14px}
  .sec-h,.section-title{font-weight:700;font-size:13px;margin-bottom:5px;break-after:avoid}
  .sec-b{border:1px solid #aaa;padding:7px 10px;white-space:pre-line}
  .tbl{font-size:11.5px}.tbl td,.tbl th{padding:5px 7px}.tbl .empty{text-align:center;color:#555}
  .amt{direction:ltr;unicode-bidi:isolate;font-size:19px;font-weight:700}
  .notice{font-size:11px;margin-top:14px;color:#333}
  .sigs{display:flex;gap:30px;align-items:flex-end;justify-content:space-between;margin-top:25px}
  .sig{flex:1;text-align:center;font-size:11.5px;padding-top:18px}
  .sig .line{border-top:1px solid #555;padding-top:5px}
  .sig img.sg{display:block;margin:auto;max-width:100%;max-height:48px;object-fit:contain}
  .stamp img{display:block;max-height:60px;max-width:90px}
  .foot,.footer{font-size:10.5px;color:#464646;margin-top:20px;padding-top:7px;border-top:1px solid #aaa;display:flex;justify-content:space-between;gap:14px}
  .foot span:last-child{text-align:end}
  .pilgrim .sec,.pilgrim .notice,.pilgrim .sigs,.pilgrim .foot{margin-top:7px}
  .pilgrim .sec-h{margin-bottom:2px}.pilgrim .vh{margin-bottom:8px;padding-bottom:8px}
  .pilgrim th,.pilgrim td{padding:3px 6px;font-size:11px;line-height:1.65}
  .pilgrim .tbl th,.pilgrim .tbl td{font-size:10.5px}
  .pilgrim .party-n{font-size:14px}
  @media screen and (max-width:580px){body{padding:14px}.vh{gap:8px}.vh-brand{gap:6px}.vh-name,h1{font-size:15px}td,th,.tbl td,.tbl th{padding:4px}.sigs{gap:10px}.vh-mono{width:32px;height:32px;font-size:13px}}
  `;
}

function amountTable(label,value,words,wordsLabel){
  const e=escapeHtml;
  return `<table class="kv amount"><tbody><tr><th scope="row">${e(label)}</th><td><bdi class="amt" dir="ltr">${e(value)}</bdi></td></tr>
    ${words?`<tr><th scope="row">${e(wordsLabel)}</th><td><bdi>${e(words)}</bdi></td></tr>`:''}</tbody></table>`;
}

/** Signature lines. The Settings signature image sits on the LAST line (the authorising person); the Settings stamp sits between the lines. */
function signaturesHtml(labels, settings = {}, lang = 'en') {
  if (!labels || !labels.length) return '';
  const L = (s) => docLanguage.label(docLanguage.normLang(lang), s);
  const sigImg = /^data:image\//.test(settings.signature || '') ? `<img class="sg" src="${escapeHtml(settings.signature)}" alt="" />` : '';
  const stamp = /^data:image\//.test(settings.stamp || '') ? `<div class="stamp"><img src="${escapeHtml(settings.stamp)}" alt="" /></div>` : '';
  // The agency's signature goes on the agency's own line (the last one that is not the customer's or the supplier's).
  let own = labels.length - 1;
  for (let i = labels.length - 1; i >= 0; i--) { if (!/customer|supplier/i.test(labels[i])) { own = i; break; } }
  const cells = labels.map((x, i) => `<div class="sig">${i === own ? sigImg : ''}<div class="line">${escapeHtml(L(x))}</div></div>`);
  if (stamp && cells.length > 1) cells.splice(own, 0, stamp); else if (stamp) cells.push(stamp);
  return `<div class="sigs">${cells.join('')}</div>`;
}

module.exports = { amountTable, ACCENT, brandHtml, themeCss, signaturesHtml };
