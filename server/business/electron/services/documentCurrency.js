const { getDb } = require('../../src/database/db');
const currencyService = require('./currencyService');

/**
 * Which currency a document is in. The software uses ONE currency for everything (Settings > Currency), so every
 * invoice, payment, booking and account is in it. These helpers exist so the services never decide this themselves.
 */

function baseCurrency(db = getDb()) {
  return currencyService.getCurrency(db);
}

// Kept as functions (not constants) so a service can pass whatever it has; the answer is always the agency currency.
function bookingCurrency(db = getDb()) { return baseCurrency(db); }
function accountCurrency(db = getDb()) { return baseCurrency(db); }
function forInvoice(db = getDb()) { return baseCurrency(db); }

/** Currency details for a new customer payment: the amount that moves through the account is the amount paid. */
function forPayment(db = getDb(), { amount } = {}) {
  return { currency: baseCurrency(db), accountCurrency: baseCurrency(db), cross: false, received: Number(amount) };
}

module.exports = { baseCurrency, bookingCurrency, accountCurrency, forInvoice, forPayment };
