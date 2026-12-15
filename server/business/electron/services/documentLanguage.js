/**
 * Urdu / bilingual printed documents (invoice, receipt, payment voucher).
 *   lang 'en'   - English only (what every document looked like before)
 *   lang 'ur'   - Urdu, right-to-left, Urdu labels
 *   lang 'both' - English with the Urdu next to it ("Receipt No. / رسید نمبر")
 * Only the fixed wording of the documents is translated here (labels, headings, amount in words). Names, addresses, notes and descriptions are
 * printed exactly as typed - type them in Urdu if you want them in Urdu (the customer also has a separate "Name in Urdu" for this).
 * The app's own screens are not translated.
 */
const LANGS = ['en', 'ur', 'both'];
const normLang = (l) => (LANGS.includes(l) ? l : 'en');

const UR = {
  // receipt / voucher
  'Payment Receipt': 'ادائیگی کی رسید', 'Refund Voucher': 'واپسی کا واؤچر', 'Payment Voucher': 'ادائیگی کا واؤچر',
  'Receipt Details': 'رسید کی تفصیل', 'Refund Details': 'واپسی کی تفصیل',
  'Receipt No.': 'رسید نمبر', 'Refund No.': 'واپسی نمبر', 'Voucher No.': 'واؤچر نمبر', Date: 'تاریخ',
  'Received From': 'وصول کنندہ از', 'Paid To': 'ادا کیا گیا بنام', Phone: 'فون', Amount: 'رقم', 'Amount in Words': 'رقم الفاظ میں',
  'Payment Method': 'ادائیگی کا طریقہ', Account: 'اکاؤنٹ', 'Reference / Cheque No.': 'حوالہ / چیک نمبر',
  'Against Invoice': 'انوائس کے مقابل', 'Against Supplier Bill': 'سپلائر بل کے مقابل', Booking: 'بکنگ',
  'Invoice Total': 'انوائس کی کل رقم', 'Balance Remaining': 'بقایا رقم', 'Bill Total': 'بل کی کل رقم', Type: 'قسم', Notes: 'نوٹس',
  'Customer signature': 'گاہک کے دستخط', 'Received by (signature)': 'وصول کنندہ کے دستخط', 'Authorised by': 'منظور کنندہ',
  'Prepared by': 'تیار کنندہ', 'Approved by': 'منظور کنندہ', 'Received by (supplier)': 'وصول کنندہ (سپلائر)',
  'This is a computer-generated document.': 'یہ کمپیوٹر سے تیار کردہ دستاویز ہے۔',
  'Generated on': 'تیار کردہ بتاریخ', 'this voucher is not a financial invoice.': 'یہ واؤچر مالی انوائس نہیں ہے۔',
  // payment methods
  Cash: 'نقد', 'Bank Transfer': 'بینک ٹرانسفر', Cheque: 'چیک', Card: 'کارڈ', Online: 'آن لائن',
  Advance: 'پیشگی', Partial: 'جزوی', Full: 'مکمل', Refund: 'واپسی',
  // invoice
  Invoice: 'انوائس', 'Invoice No.': 'انوائس نمبر', 'Invoice Date': 'انوائس کی تاریخ', 'Due Date': 'آخری تاریخ', Due: 'واجب الادا', 'Bill To': 'بنام',
  Description: 'تفصیل', Rate: 'نرخ', Qty: 'تعداد', 'Unit Price': 'فی یونٹ قیمت', 'Line Total': 'کل', SUBTOTAL: 'ذیلی کل', DISCOUNT: 'رعایت', TAX: 'ٹیکس',
  TOTAL: 'کل رقم', 'BALANCE DUE': 'بقایا رقم', Payment: 'ادائیگی', Agent: 'ایجنٹ', 'Booking Ref': 'بکنگ حوالہ', 'Terms & Conditions': 'شرائط و ضوابط',
  'Bank Details': 'بینک کی تفصیل', CANCELLED: 'منسوخ', Email: 'ای میل', Address: 'پتہ', 'Advance / other payment': 'پیشگی / دیگر ادائیگی'
};

/** One label in the document's language. */
function label(lang, en) {
  const l = normLang(lang);
  const ur = UR[en];
  if (l === 'en' || !ur) return en;
  return l === 'ur' ? ur : `${en} / ${ur}`;
}

/** Fonts that draw Urdu (Nastaliq first where installed, then the Naskh fonts every Windows PC has). */
const URDU_FONTS = "'Jameel Noori Nastaleeq', 'Noto Nastaliq Urdu', 'Urdu Typesetting', 'Segoe UI', Tahoma, Arial, sans-serif";

// ---- amount in words, in Urdu (Lakh / Crore grouping) ----
const U0_99 = ['صفر', 'ایک', 'دو', 'تین', 'چار', 'پانچ', 'چھ', 'سات', 'آٹھ', 'نو', 'دس', 'گیارہ', 'بارہ', 'تیرہ', 'چودہ', 'پندرہ', 'سولہ', 'سترہ', 'اٹھارہ', 'انیس',
  'بیس', 'اکیس', 'بائیس', 'تئیس', 'چوبیس', 'پچیس', 'چھبیس', 'ستائیس', 'اٹھائیس', 'انتیس', 'تیس', 'اکتیس', 'بتیس', 'تینتیس', 'چونتیس', 'پینتیس', 'چھتیس', 'سینتیس', 'اڑتیس', 'انتالیس',
  'چالیس', 'اکتالیس', 'بیالیس', 'تینتالیس', 'چوالیس', 'پینتالیس', 'چھیالیس', 'سینتالیس', 'اڑتالیس', 'انچاس', 'پچاس', 'اکیاون', 'باون', 'ترپن', 'چون', 'پچپن', 'چھپن', 'ستاون', 'اٹھاون', 'انسٹھ',
  'ساٹھ', 'اکسٹھ', 'باسٹھ', 'تریسٹھ', 'چوسٹھ', 'پینسٹھ', 'چھیاسٹھ', 'سڑسٹھ', 'اڑسٹھ', 'انہتر', 'ستر', 'اکہتر', 'بہتر', 'تہتر', 'چوہتر', 'پچھتر', 'چھہتر', 'ستتر', 'اٹھہتر', 'اناسی',
  'اسی', 'اکیاسی', 'بیاسی', 'تراسی', 'چوراسی', 'پچاسی', 'چھیاسی', 'ستاسی', 'اٹھاسی', 'نواسی', 'نوے', 'اکانوے', 'بانوے', 'ترانوے', 'چورانوے', 'پچانوے', 'چھیانوے', 'ستانوے', 'اٹھانوے', 'ننانوے'];

function urdu0to999(n) {
  const parts = [];
  if (n >= 100) { parts.push(`${U0_99[Math.floor(n / 100)]} سو`); n %= 100; }
  if (n > 0) parts.push(U0_99[n]);
  return parts.join(' ');
}

/** 1250.5 -> "ایک ہزار دو سو پچاس اور پچاس پیسے". Whole part uses Arab / Crore / Lakh / Thousand. */
function amountInWordsUrdu(amount) {
  const total = Math.round(Math.abs(Number(amount) || 0) * 100);
  let whole = Math.floor(total / 100); const paisa = total % 100;
  const out = [];
  if (whole === 0) out.push(U0_99[0]);
  else {
    for (const [v, name] of [[1e9, 'ارب'], [1e7, 'کروڑ'], [1e5, 'لاکھ'], [1e3, 'ہزار']]) {
      if (whole >= v) { out.push(`${urdu0to999(Math.floor(whole / v))} ${name}`); whole %= v; }
    }
    if (whole > 0) out.push(urdu0to999(whole));
  }
  return paisa ? `${out.join(' ')} اور ${U0_99[paisa]} پیسے` : out.join(' ');
}

module.exports = { LANGS, normLang, label, UR, URDU_FONTS, amountInWordsUrdu };
