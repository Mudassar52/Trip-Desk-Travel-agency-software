// Formats an amount in the agency's ONE currency (Settings > Currency): PKR -> "Rs. 50,000", USD -> "$50,000.00".
// PKR keeps its original whole-rupee format so existing invoices/reports look exactly as before.
// Any second argument (an old per-document currency code) is ignored on purpose - there is only one currency.
const currencyService = require('./currencyService');

function formatMoney(amount) {
  const code = currencyService.getCurrency();
  const c = currencyService.info(code);
  const n = Number(amount || 0);
  if (code === 'PKR') return `${c.symbol}${n.toLocaleString('en-PK')}`;
  return `${c.symbol}${n.toLocaleString('en-GB', { minimumFractionDigits: c.decimals, maximumFractionDigits: c.decimals })}`;
}

module.exports = { formatMoney };
