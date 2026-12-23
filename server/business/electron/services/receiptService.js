const { getDb } = require('../../src/database/db');
const settingsService = require('./settingsService');
const { amountTable, signaturesHtml } = require('./voucherTheme');
const currencyService = require('./currencyService');
const { escapeHtml } = require('./templateEngine');
const { shell, kv, agencyBlockHtml, money } = require('./voucherService');
const docLanguage = require('./documentLanguage');

/**
 * Printable customer RECEIPT (money in / refund out) and supplier PAYMENT VOUCHER (money paid to a supplier).
 * They reuse the agency header and A4 layout of the booking vouchers. Receipt numbers are the payment ids
 * (PAY-00012 / SPAY-00012) - the same numbers the ledger and General Ledger use.
 */
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function below1000(n) {
  const parts = [];
  if (n >= 100) { parts.push(`${ONES[Math.floor(n / 100)]} Hundred`); n %= 100; }
  if (n >= 20) { parts.push(TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : '')); } else if (n > 0) parts.push(ONES[n]);
  return parts.join(' ');
}

/** 1250.5 -> "One Thousand Two Hundred Fifty and 50/100". South-Asian grouping (Lakh / Crore) is not used: plain international words. */
function amountInWords(amount) {
  const total = Math.round(Math.abs(Number(amount) || 0) * 100);
  let whole = Math.floor(total / 100); const cents = total % 100;
  if (whole === 0) return `Zero and ${String(cents).padStart(2, '0')}/100`;
  const scales = [[1e9, 'Billion'], [1e6, 'Million'], [1e3, 'Thousand']];
  const out = [];
  for (const [v, name] of scales) { if (whole >= v) { out.push(`${below1000(Math.floor(whole / v))} ${name}`); whole %= v; } }
  if (whole > 0) out.push(below1000(whole));
  return `${out.join(' ')} and ${String(cents).padStart(2, '0')}/100`;
}

/** The amount in words in the document's language (Urdu uses Lakh / Crore). */
function wordsFor(lang, amount, currency) {
  const en = `${amountInWords(amount)} (${currency})`;
  const ur = `${docLanguage.amountInWordsUrdu(amount)} (${currency})`;
  return lang === 'ur' ? ur : lang === 'both' ? `${en} / ${ur}` : en;
}
function nameFor(lang, name, urdu) {
  if (lang === 'en' || !urdu) return name;
  return lang === 'ur' ? urdu : `${name} / ${urdu}`;
}

function accountName(db, type, id) {
  if (!type || !id) return null;
  const t = type === 'Bank' ? 'bank_accounts' : 'cash_accounts';
  const a = db.prepare(`SELECT account_name FROM ${t} WHERE id = ?`).get(id);
  return a ? `${type}: ${a.account_name}` : null;
}

function buildReceiptHtml(paymentId, langIn = 'en') {
  const lang = docLanguage.normLang(langIn);
  const L = (t) => docLanguage.label(lang, t);
  const db = getDb();
  const p = db.prepare(
    `SELECT p.*, c.full_name AS customer_name, c.name_urdu AS customer_name_urdu, c.phone AS customer_phone, i.invoice_number, i.total AS invoice_total, i.remaining_amount AS invoice_remaining, b.booking_code, CASE WHEN p.payment_type='Refund' THEN
          (SELECT bc.id FROM refunds rf JOIN booking_cancellations bc ON bc.id=rf.cancellation_id
           WHERE rf.payment_id=p.id AND bc.booking_id=COALESCE(p.booking_id,i.booking_id) ORDER BY bc.id DESC LIMIT 1)
        END AS cancellation_id
       FROM payments p JOIN customers c ON c.id = p.customer_id LEFT JOIN invoices i ON i.id = p.invoice_id LEFT JOIN bookings b ON b.id = COALESCE(p.booking_id,i.booking_id) WHERE p.id = ?`
  ).get(paymentId);
  if (!p) throw new Error('Payment not found.');
  const settings = settingsService.getAll();
  const currency = currencyService.getCurrency();
  const refund = p.payment_type === 'Refund';
  const number = `PAY-${String(p.id).padStart(5, '0')}`;
  const body = `
    <p class="section-title">${L(refund ? 'Refund Details' : 'Receipt Details')}</p>
    ${kv([
      [refund ? 'Refund No.' : 'Receipt No.', number], ['Date', String(p.payment_date || '').slice(0, 10)],
      [refund ? 'Paid To' : 'Received From', nameFor(lang, p.customer_name, p.customer_name_urdu)], ['Phone', p.customer_phone],

      ['Payment Method', p.payment_method ? L(p.payment_method) : p.payment_method], ['Account', accountName(db, p.account_type, p.account_id)], ['Reference / Cheque No.', p.reference],
      ['Cancellation No.',p.cancellation_id?'#'+p.cancellation_id:null],
      ['Original Advance',p.advance_source_id?'PAY-'+String(p.advance_source_id).padStart(5,'0'):null],
      ['Against Invoice', p.invoice_number], ['Booking', p.booking_code],
      ...(p.invoice_number && !refund ? [['Invoice Total', money(p.invoice_total, currency)], ['Balance Remaining', money(p.invoice_remaining, currency)]] : []),
      ['Type', p.payment_type ? L(p.payment_type) : p.payment_type], ['Notes', p.notes]
    ].filter(([, v]) => v !== null && v !== undefined && v !== ''), lang)}
    ${amountTable(L('Amount'),money(p.amount,currency),wordsFor(lang,p.amount,currency),L('Amount in Words'))}
    ${signaturesHtml(refund ? ['Customer signature', 'Authorised by'] : ['Received by (signature)', 'Customer signature'], settings, lang)}`;
  return { html: shell(L(p.cancellation_id?'Booking Cancellation Refund':p.advance_source_id?'Customer Advance Refund':refund ? 'Refund Voucher' : 'Payment Receipt'), agencyBlockHtml(settings), body, L('This is a computer-generated document.'), lang, null, true), suggestedName: `${number}-${String(p.customer_name).replace(/[^\w]+/g, '_')}.pdf` };
}

function buildSupplierReturn(number, langIn) {
  const db=getDb();
  const lang=docLanguage.normLang(langIn);
  const L=t=>docLanguage.label(lang,t);
  const cancellation=number.startsWith('SREF-');
  const sql=cancellation
    ? `SELECT r.*,s.name AS supplier_name,b.booking_code,st.cancellation_id,st.notes AS settlement_notes
       FROM supplier_refund_receipts r JOIN suppliers s ON s.id=r.supplier_id
       JOIN supplier_cancellation_settlements st ON st.id=r.settlement_id
       LEFT JOIN bookings b ON b.id=r.booking_id WHERE r.id=? AND r.status='Active'`
    : `SELECT r.*,s.name AS supplier_name FROM supplier_advance_returns r
       JOIN suppliers s ON s.id=r.supplier_id WHERE r.id=? AND r.status='Active'`;
  const r=db.prepare(sql).get(Number(number.slice(5)));
  if(!r) throw Error('Supplier receipt missing or voided.');
  const settings=settingsService.getAll();
  const currency=currencyService.getCurrency();
  const body=kv([
    ['Receipt No.', number],['Date',r.receipt_date.slice(0,10)],['Received From',r.supplier_name],
    ...(cancellation
      ? [['Booking',r.booking_code||'#'+r.booking_id],r.cancellation_id?['Cancellation No.','#'+r.cancellation_id]:['Ticket',r.settlement_notes],['Settlement','SET-'+r.settlement_id]]
      : [['Original Advance','SPAY-'+String(r.supplier_payment_id).padStart(5,'0')]]),
    ['Payment Method',L(r.payment_method||(r.account_type==='Cash'?'Cash':'Bank Transfer'))],
    ['Account',accountName(db,r.account_type,r.account_id)],['Reference / Cheque No.',r.reference],['Notes',cancellation?r.notes||undefined:r.reason]
  ],lang)+amountTable(L('Amount'),money(r.amount,currency),wordsFor(lang,r.amount,currency),L('Amount in Words'))
    +signaturesHtml(['Received by (signature)','Authorised by'],settings,lang);
  return {html:shell(L(cancellation?'Supplier Cancellation Refund Receipt':'Supplier Advance Return Receipt'),agencyBlockHtml(settings),body,L('This is a computer-generated document.'),lang,null,true),suggestedName:number+'.pdf'};
}

function buildPaymentVoucherHtml(supplierPaymentId, langIn = 'en') {
  if(typeof supplierPaymentId==='string' && /^(?:SRET|SREF)-[0-9]{5,10}$/.test(supplierPaymentId)){
    const number=supplierPaymentId.slice(0,5)+String(Number(supplierPaymentId.slice(5))).padStart(5,'0');
    return buildSupplierReturn(number,langIn);
  }
  const lang = docLanguage.normLang(langIn);
  const L = (t) => docLanguage.label(lang, t);
  const db = getDb();
  const p = db.prepare(
    `SELECT sp.*, s.name AS supplier_name, s.phone AS supplier_phone, si.invoice_number AS bill_number, si.total AS bill_total, si.remaining_amount AS bill_remaining, b.booking_code
       FROM supplier_payments sp JOIN suppliers s ON s.id = sp.supplier_id LEFT JOIN supplier_invoices si ON si.id = sp.supplier_invoice_id LEFT JOIN bookings b ON b.id = sp.booking_id WHERE sp.id = ?`
  ).get(supplierPaymentId);
  if (!p) throw new Error('Supplier payment not found.');
  const settings = settingsService.getAll();
  const currency = currencyService.getCurrency();
  const number = `SPAY-${String(p.id).padStart(5, '0')}`;
  const body = `
    <p class="section-title">${L('Payment Voucher')}</p>
    ${kv([
      ['Voucher No.', number], ['Date', String(p.payment_date || '').slice(0, 10)], ['Paid To', p.supplier_name], ['Phone', p.supplier_phone],

      ['Payment Method', p.payment_method ? L(p.payment_method) : p.payment_method], ['Account', accountName(db, p.account_type, p.account_id)], ['Reference / Cheque No.', p.reference],
      ['Against Supplier Bill', p.bill_number], ['Booking', p.booking_code],
      ...(p.bill_number ? [['Bill Total', money(p.bill_total, currency)], ['Balance Remaining', money(p.bill_remaining, currency)]] : []),
      ['Notes', p.notes]
    ].filter(([, v]) => v !== null && v !== undefined && v !== ''), lang)}
    ${amountTable(L('Amount'),money(p.amount,currency),wordsFor(lang,p.amount,currency),L('Amount in Words'))}
    ${signaturesHtml(['Prepared by', 'Approved by', 'Received by (supplier)'], settings, lang)}`;
  return { html: shell(L('Payment Voucher'), agencyBlockHtml(settings), body, L('This is a computer-generated document.'), lang, null, true), suggestedName: `${number}-${String(p.supplier_name).replace(/[^\w]+/g, '_')}.pdf` };
}

module.exports = { amountInWords, buildReceiptHtml, buildPaymentVoucherHtml };
