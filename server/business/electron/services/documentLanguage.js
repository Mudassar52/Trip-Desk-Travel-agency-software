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
  "Accommodation": "رہائش",
  "Airline": "ایئر لائن",
  "Amount Paid": "ادا شدہ رقم",
  "Amount Received": "وصول شدہ رقم",
  "Application No.": "درخواست نمبر",
  "Baggage": "سامان",
  "Booked For": "بکنگ برائے",
  "Booking Date": "بکنگ کی تاریخ",
  "Booking Details": "بکنگ کی تفصیل",
  "Booking No.": "بکنگ نمبر",
  "Check-in": "آمد",
  "Check-out": "روانگی",
  "Checked by": "جانچ کنندہ",
  "City": "شہر",
  "Confirmed": "تصدیق شدہ",
  "Country": "ملک",
  "Country / Type": "ملک اور قسم",
  "Credit": "کریڈٹ",
  "Debit": "ڈیبٹ",
  "Departure": "روانگی",
  "Documents Pending": "دستاویزات درکار ہیں",
  "Drop": "منزل",
  "Drop Location": "اترنے کی جگہ",
  "Flight": "پرواز",
  "Flight Details": "پرواز کی تفصیل",
  "Flight No.": "پرواز نمبر",
  "Flights": "پروازیں",
  "From": "سے",
  "Guest": "مہمان",
  "Guests": "مہمان",
  "Hotel": "ہوٹل",
  "Hotel Details": "ہوٹل کی تفصیل",
  "Hotel Name": "ہوٹل کا نام",
  "Issued by": "جاری کنندہ",
  "Journal Entry": "جرنل اندراج",
  "Lead Passenger": "مرکزی مسافر",
  "Lead Pilgrim": "مرکزی زائر",
  "Ledger Ref.": "لیجر حوالہ",
  "Name": "نام",
  "Narration": "تفصیل",
  "Nights": "راتیں",
  "Number of Guests": "مہمانوں کی تعداد",
  "Number of Rooms": "کمروں کی تعداد",
  "Paid": "ادا شدہ",
  "Passenger": "مسافر",
  "Passengers": "مسافر",
  "Passport Expiry": "پاسپورٹ کی میعاد",
  "Passport No.": "پاسپورٹ نمبر",
  "Payment Details": "ادائیگی کی تفصیل",
  "Payment Record": "ادائیگی کا ریکارڈ",
  "Payment Status": "ادائیگی کی صورتِ حال",
  "Payment Type": "ادائیگی کی قسم",
  "Pickup": "روانگی",
  "Pickup & Drop": "روانگی اور منزل",
  "Pickup Location": "روانگی کی جگہ",
  "Pilgrims": "زائرین",
  "Posted": "درج شدہ",
  "Processing Dates": "کارروائی کی تاریخیں",
  "Reason": "وجہ",
  "Refund Amount": "واپس کی گئی رقم",
  "Refund Date": "واپسی کی تاریخ",
  "Refund Reference": "رقم کی واپسی کا حوالہ",
  "Refunded": "واپس ادا شدہ",
  "Refunded To": "رقم واپس کی گئی بنام",
  "Relationship": "رشتہ",
  "Room": "کمرہ",
  "Route": "راستہ",
  "Route & Timing": "راستہ اور اوقات",
  "Scheduled": "طے شدہ",
  "Seat": "نشست",
  "Status": "حالت",
  "Stay Details": "قیام کی تفصیل",
  "Ticket No.": "ٹکٹ نمبر",
  "To": "تک",
  "Transport": "ٹرانسپورٹ",
  "Vehicle": "گاڑی",
  "Vehicle & Driver": "گاڑی اور ڈرائیور",
  "Visa": "ویزا",
  "Visa Details": "ویزا کی تفصیل",
  "Visa No.": "ویزا نمبر",
  "Pending": "زیر التوا",
  "Cancelled": "منسوخ",
  "Reversed": "واپس لیا گیا",
  "Completed": "مکمل",
  "Approved": "منظور شدہ",
  "Rejected": "مسترد",
  "Unpaid": "غیر ادا شدہ",
  "Partially Paid": "جزوی ادائیگی",
  "Total": "کل",
  "Package": "پیکیج",
  "Return": "واپسی",
  "Duration": "مدت",
  "Entry Details": "اندراج کی تفصیل",
  "Posted By": "درج کنندہ",
  "Class": "درجہ",
  "Arrival": "آمد",
  "Visa Type": "ویزا کی قسم",
  "Driver": "ڈرائیور",
  "Vehicle No.": "گاڑی نمبر",
  "Arrival Date": "آمد کی تاریخ",
  "Departure Date": "روانگی کی تاریخ",
  // receipt / voucher
  'Booking Cancellation Refund': 'بکنگ منسوخی پر رقم کی واپسی',
  'Supplier Cancellation Refund Receipt': 'بکنگ منسوخی پر سپلائر سے رقم کی وصولی',
  'Cancellation No.': 'منسوخی نمبر', 'Settlement': 'تصفیہ',
  'Supplier Advance Return Receipt': 'سپلائر سے پیشگی رقم کی واپسی کی رسید',
  'Cancellation credit': 'منسوخی کا کریڈٹ', 'Refund pending': 'رقم کی واپسی باقی ہے',
  'Customer Advance Refund': 'گاہک کو پیشگی رقم کی واپسی',
  'Original Advance': 'اصل پیشگی رقم',
  'Payment Receipt': 'ادائیگی کی رسید', 'Refund Voucher': 'واپسی کا واؤچر', 'Payment Voucher': 'ادائیگی کا واؤچر',
  'Receipt Details': 'رسید کی تفصیل', 'Refund Details': 'واپسی کی تفصیل',
  'Receipt No.': 'رسید نمبر', 'Refund No.': 'واپسی نمبر', 'Voucher No.': 'واؤچر نمبر', Date: 'تاریخ',
  'Received From': 'رقم دینے والا', 'Paid To': 'ادا کیا گیا بنام', Phone: 'فون', Amount: 'رقم', 'Amount in Words': 'رقم الفاظ میں',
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
