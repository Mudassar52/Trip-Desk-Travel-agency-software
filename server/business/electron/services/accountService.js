const { getDb } = require('../../src/database/db');
const money = require('./money');
const currencyService = require('./currencyService');
const periodLock = require('./periodLockService');

const TXN_TYPES = ['Deposit', 'Withdrawal', 'CustomerPayment', 'SupplierPayment', 'Expense', 'Transfer', 'Refund', 'Reversal', 'Supplier Advance Return', 'Supplier Advance Return Void'];

function table(type) {
  if (type !== 'Bank' && type !== 'Cash') throw new Error('Account type must be Bank or Cash.');
  return type === 'Bank' ? 'bank_accounts' : 'cash_accounts';
}

function validate(type, payload) {
  if (!payload.account_name || !payload.account_name.trim()) throw new Error('Account name is required.');
  if (type === 'Bank' && !payload.bank_name) throw new Error('Bank name is required for a bank account.');
}

// ------------------------------------------------------------- CRUD
function list(type, { includeInactive = false } = {}) {
  const db = getDb();
  const t = table(type);
  const where = includeInactive ? '' : "WHERE status = 'Active'";
  return db.prepare(`SELECT * FROM ${t} ${where} ORDER BY account_name`).all();
}

function listBank(opts) { return list('Bank', opts); }
function listCash(opts) { return list('Cash', opts); }

function get(type, id) {
  const db = getDb();
  const t = table(type);
  const account = db.prepare(`SELECT * FROM ${t} WHERE id = ?`).get(id);
  if (!account) throw new Error('Account not found.');
  const transactions = db
    .prepare(`SELECT * FROM account_transactions WHERE account_type = ? AND account_id = ? ORDER BY transaction_date DESC, id DESC`)
    .all(type, id);
  return { ...account, transactions };
}

function create(type, payload) {
  validate(type, payload);
  const db = getDb();
  const t = table(type);
  const opening = Number(payload.opening_balance ?? 0);
  if (!Number.isFinite(opening) || opening < 0 || money.round2(opening) !== opening)
    throw new Error('Opening balance must be zero or positive with up to two decimal places.');

  const result = db
    .prepare(
      type === 'Bank'
        ? `INSERT INTO bank_accounts (account_name, bank_name, account_number, currency, opening_balance, current_balance, status)
           VALUES (@account_name, @bank_name, @account_number, @currency, @opening_balance, @opening_balance, @status)`
        : `INSERT INTO cash_accounts (account_name, currency, opening_balance, current_balance, status)
           VALUES (@account_name, @currency, @opening_balance, @opening_balance, @status)`
    )
    .run({
      account_name: payload.account_name.trim(),
      bank_name: payload.bank_name || null,
      account_number: payload.account_number || null,
      currency: currencyService.getCurrency(db),
      opening_balance: opening,
      status: payload.status || 'Active'
    });

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Account Created', ?, ?, ?)`
  ).run(t, result.lastInsertRowid, `${type} account "${payload.account_name}" created with opening balance ${opening}`);

  return { id: result.lastInsertRowid };
}

function update(type, id, payload) {
  validate(type, payload);
  const db = getDb();
  const t = table(type);
  const existing = db.prepare(`SELECT id FROM ${t} WHERE id = ?`).get(id);
  if (!existing) throw new Error('Account not found.');

  db.prepare(
    type === 'Bank'
      ? `UPDATE bank_accounts SET account_name=@account_name, bank_name=@bank_name, account_number=@account_number, currency=@currency, status=@status WHERE id=@id`
      : `UPDATE cash_accounts SET account_name=@account_name, currency=@currency, status=@status WHERE id=@id`
  ).run({
    id,
    account_name: payload.account_name.trim(),
    bank_name: payload.bank_name || null,
    account_number: payload.account_number || null,
    currency: currencyService.getCurrency(db),
    status: payload.status || 'Active'
  });

  db.prepare(
    `INSERT INTO audit_logs (action, record_type, record_id, description) VALUES ('Account Updated', ?, ?, ?)`
  ).run(t, id, `${type} account "${payload.account_name}" updated`);

  return { success: true };
}

function remove(type, id) {
  const db = getDb();
  const t = table(type);
  const inUse = db.prepare('SELECT COUNT(*) AS c FROM account_transactions WHERE account_type = ? AND account_id = ?').get(type, id).c;
  if (inUse > 0) throw new Error('This account has transaction history and cannot be deleted. Mark it Inactive instead.');
  db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(id);
  return { success: true };
}

// ------------------------------------------------------- Transactions
/** Posts a transaction and updates the account's running balance. direction is 'In' or 'Out'. Used both by this service's manual entries and by other services (payments, expenses, refunds) posting against a real account. */
function postTransaction(db, entry, options) {
  // Standalone deposits and withdrawals need the same atomic posting as linked payments.
  if (db.inTransaction) return postLocked(db, entry, options);
  return db.transaction(() => postLocked(db, entry, options))();
}

function postLocked(db, { account_type, account_id, amount, direction, transaction_type, reference_type = 'manual', reference_id = null, description, date = null }, {fromOpening=false}={}) {
  const supplierVoid = direction === 'Out' && ['Supplier Refund Reversal', 'Supplier Advance Return Void'].includes(transaction_type);
  // Old unlinked receipts never touched an account. Their reversal must not invent a cash movement.
  if (transaction_type === 'Reversal' && !account_type && !account_id) return;
  if (!['Cash','Bank'].includes(account_type) || !Number.isSafeInteger(Number(account_id)) || Number(account_id) <= 0)
    throw new Error('Select a Cash or Bank account before recording this transaction.');
  amount = Number(amount);
  if (!['In','Out'].includes(direction) || !Number.isFinite(amount) || amount <= 0 || money.round2(amount) !== amount)
    throw new Error('Account entry requires a positive amount with up to two decimal places.');
  const t = table(account_type);
  // Hold the original account lock until the receipt and ledger changes commit.
  const account = db.prepare(`SELECT * FROM ${t} WHERE id = ? FOR UPDATE`).get(account_id);
  if (!account) throw new Error(`Selected ${account_type.toLowerCase()} account does not exist.`);
  if (account.status !== 'Active' && transaction_type !== 'Reversal' && !supplierVoid)
    throw new Error('Select an active Cash or Bank account.');
  if (!fromOpening && direction === 'Out' && !money.gte(account.current_balance, amount)) {
    const fmt = n => Number(n).toLocaleString('en-US', {minimumFractionDigits:2,maximumFractionDigits:2});
    throw new Error(`${supplierVoid ? 'Cannot void receipt.' : 'Entry blocked.'} Insufficient balance in the ${account_type} account (${account.account_name}). Available ${fmt(account.current_balance)}, required ${fmt(amount)}, short by ${fmt(money.sub(amount,account.current_balance))}. Check the account entries before retrying.`);
  }

  const inserted = db.prepare(
    `INSERT INTO account_transactions (account_type, account_id, transaction_type, amount, direction, reference_type, reference_id, description, transaction_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
  ).run(account_type, account_id, transaction_type, amount, direction, reference_type, reference_id, description || null, date);

  const delta = direction === 'In' ? amount : -amount;
  if (fromOpening) {
    // Separate a historical posting from the opening figure without moving today's balance.
    if (money.sub(account.opening_balance,delta)<0) throw Error('Insufficient opening balance.');
    db.prepare(`UPDATE ${t} SET opening_balance=ROUND(opening_balance-?,2) WHERE id=?`).run(delta,account_id);
  } else db.prepare(`UPDATE ${t} SET current_balance = ROUND(current_balance + ?, 2) WHERE id = ?`).run(delta, account_id);
  return inserted.lastInsertRowid;
}

function manualDeposit({ account_type, account_id, amount, description }) {
  periodLock.assertOpen(null, 'This deposit');
  if (!(Number(amount) > 0)) throw new Error('Amount must be greater than zero.');
  const db = getDb();
  postTransaction(db, { account_type, account_id, amount: Number(amount), direction: 'In', transaction_type: 'Deposit', description: description || 'Manual deposit' });
  return { success: true };
}

function manualWithdrawal({ account_type, account_id, amount, description }) {
  periodLock.assertOpen(null, 'This withdrawal');
  if (!(Number(amount) > 0)) throw new Error('Amount must be greater than zero.');
  const db = getDb();
  postTransaction(db, { account_type, account_id, amount: Number(amount), direction: 'Out', transaction_type: 'Withdrawal', description: description || 'Manual withdrawal' });
  return { success: true };
}

function transfer({ from_type, from_id, to_type, to_id, amount, description }) {
  periodLock.assertOpen(null, 'This transfer');
  if (!(Number(amount) > 0)) throw new Error('Amount must be greater than zero.');
  if (from_type === to_type && Number(from_id) === Number(to_id)) throw new Error('Source and destination accounts must be different.');
  const db = getDb();
  const inAmount = Number(amount);

  const tx = db.transaction(() => {
    // Lock the pair in a stable order, including for simultaneous opposite transfers.
    const pair = [[table(from_type), Number(from_id)], [table(to_type), Number(to_id)]];
    for (const [name,id] of pair.sort()) {
      if (!db.prepare(`SELECT id FROM ${name} WHERE id=? FOR UPDATE`).get(id))
        throw new Error('Transfer account not found.');
    }
    // Both legs share one reference (the outgoing leg's id) so the General Ledger can treat them as one transfer.
    const outId = postTransaction(db, { account_type: from_type, account_id: from_id, amount: Number(amount), direction: 'Out', transaction_type: 'Transfer', reference_type: 'transfer', description: description || `Transfer to ${to_type} account #${to_id}` });
    if (outId) db.prepare('UPDATE account_transactions SET reference_id = ? WHERE id = ?').run(outId, outId);
    postTransaction(db, { account_type: to_type, account_id: to_id, amount: inAmount, direction: 'In', transaction_type: 'Transfer', reference_type: 'transfer', reference_id: outId, description: description || `Transfer from ${from_type} account #${from_id}` });
  });
  tx();
  return { success: true };
}

module.exports = {
  TXN_TYPES, list, listBank, listCash, get, create, update, remove,
  postTransaction, manualDeposit, manualWithdrawal, transfer
};
