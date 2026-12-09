const { buildSnapshot, verify, fingerprint, SYNCED_TABLES } = require('../migration/snapshot');
const U = (n) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;

// A small agency in the shape the CENTRAL database holds it (column objects + translated references).
const central = () => ({
  customers: [{ sync_id: U(1), cols: { full_name: 'Ali Raza', phone: '0300' }, fk: {} }, { sync_id: U(2), cols: { full_name: 'Sara Khan', phone: '0311' }, fk: {} }],
  bookings: [{ sync_id: U(10), cols: { booking_code: 'BK-1', total_price: 300000, paid_amount: 100000 }, fk: { customer_id: U(1) } }],
  invoices: [{ sync_id: U(20), cols: { invoice_number: 'INV-1', subtotal: 300000, discount: 0, tax: 0, total: 300000, paid_amount: 100000, status: 'Partially Paid' }, fk: { customer_id: U(1), booking_id: U(10) } }],
  invoice_items: [{ sync_id: U(21), cols: { description: 'Package', quantity: 1, unit_price: 300000, line_total: 300000 }, fk: { invoice_id: U(20) } }],
  payments: [{ sync_id: U(30), cols: { amount: 100000, payment_method: 'Bank Transfer', account_type: 'Bank' }, fk: { customer_id: U(1), invoice_id: U(20), account_id: U(40) } }],
  ledger_entries: [{ sync_id: U(50), cols: { debit: 300000, credit: 0 }, fk: { customer_id: U(1), invoice_id: U(20) } }, { sync_id: U(51), cols: { debit: 0, credit: 100000 }, fk: { customer_id: U(1), payment_id: U(30) } }],
  bank_accounts: [{ sync_id: U(40), cols: { account_name: 'Meezan', opening_balance: 1000, current_balance: 101000 }, fk: {} }],
  cash_accounts: [{ sync_id: U(41), cols: { account_name: 'Office', opening_balance: 500, current_balance: 500 }, fk: {} }],
  account_transactions: [{ sync_id: U(60), cols: { amount: 100000, direction: 'In', account_type: 'Bank', reference_type: 'payments' }, fk: { account_id: U(40), reference_id: U(30) } }]
});
const REFERENCES = { bookings: { customer_id: 'customers' }, invoices: { customer_id: 'customers', booking_id: 'bookings' }, invoice_items: { invoice_id: 'invoices' }, payments: { customer_id: 'customers', invoice_id: 'invoices' }, ledger_entries: { customer_id: 'customers', invoice_id: 'invoices', payment_id: 'payments' } };
const POLY = { payments: [{ idCol: 'account_id', typeCol: 'account_type', targets: { Bank: 'bank_accounts', Cash: 'cash_accounts' } }], account_transactions: [{ idCol: 'account_id', typeCol: 'account_type', targets: { Bank: 'bank_accounts', Cash: 'cash_accounts' } }, { idCol: 'reference_id', typeCol: 'reference_type', targets: { payments: 'payments' } }] };
const auditOf = (rows) => ({ snapshot: buildSnapshot(rows, { customerRef: (r) => r.fk.customer_id || 'none' }), references: REFERENCES, poly: POLY });
const names = (r) => r.checks.filter((c) => !c.ok).map((c) => c.name);

describe('migration verification (record counts, money, references)', () => {
  it('a faithful copy passes every check', () => { const a = auditOf(central()); const r = verify(a, central()); expect(r.passed).toBe(true); expect(r.checks.length).toBeGreaterThan(30); expect(r.summary).toMatch(/all \d+ checks passed/); });
  it('does not depend on the order of records or on the ids used on each side', () => {
    const a = auditOf(central()); const c = central(); for (const t of SYNCED_TABLES) c[t].reverse();
    const local = (rows) => JSON.parse(JSON.stringify(rows).replace(/aaaaaaaa-aaaa-4aaa-8aaa-0000000000(\d\d)/g, 'bbbbbbbb-bbbb-4bbb-8bbb-0000000000$1'));
    expect(verify(a, c).passed).toBe(true); expect(verify(auditOf(local(central())), central()).passed).toBe(true);
  });
  it('a missing record is found (count, fingerprint, totals, balances)', () => {
    const c = central(); c.payments = []; const r = verify(auditOf(central()), c); expect(r.passed).toBe(false); expect(names(r)).toEqual(expect.arrayContaining(['payments: record count', 'payments.amount: total']));
  });
  it('a duplicated record is found', () => { const c = central(); c.payments.push({ ...c.payments[0], sync_id: U(31) }); const r = verify(auditOf(central()), c); expect(names(r)).toEqual(expect.arrayContaining(['payments: record count', 'payments.amount: total'])); });
  it('a changed amount by one rupee is found, a difference under a cent is tolerated', () => {
    const c = central(); c.invoices[0].cols.total = 300001; expect(names(verify(auditOf(central()), c))).toEqual(expect.arrayContaining(['invoices.total: total', 'invoices: content fingerprint']));
    const d = central(); d.bank_accounts[0].cols.current_balance = 101000.004; expect(verify(auditOf(central()), d).passed).toBe(true);
    const e = central(); e.bank_accounts[0].cols.current_balance = 101000.5; expect(names(verify(auditOf(central()), e))).toEqual(expect.arrayContaining(['bank_accounts.current_balance: total', 'bank and cash account balances']));
  });
  it('the same total in the wrong places is still caught: swapped customers on ledger lines, a changed name', () => {
    const c = central(); c.ledger_entries[1].fk.customer_id = U(2); expect(names(verify(auditOf(central()), c))).toContain('customer ledger balances (every customer)');
    const d = central(); d.customers[0].cols.full_name = 'Ali Raza Khan'; expect(names(verify(auditOf(central()), d))).toEqual(['customers: content fingerprint']);
  });
  it('movement of balances after the copy (a payment made since) does not cause a false alarm in the fingerprint, only in the money checks that are meant to show it', () => {
    const c = central(); c.invoices[0].cols.paid_amount = 150000; c.invoices[0].cols.status = 'Paid'; const r = verify(auditOf(central()), c); expect(names(r)).toEqual(['invoices.paid_amount: total']);
  });
  it('a reference to a record that does not exist is found, including account references that depend on a type', () => {
    const c = central(); c.bookings[0].fk.customer_id = U(99); c.payments[0].fk.account_id = U(41); c.account_transactions[0].fk.reference_id = U(98);
    const r = verify(auditOf(central()), c); const bad = r.checks.find((x) => x.name.startsWith('every reference')); expect(bad.ok).toBe(false); expect(bad.actual).toEqual(expect.arrayContaining(['bookings.customer_id -> customers', 'payments.account_id (Bank)', 'account_transactions.reference_id (payments)']));
  });
  it('the fingerprint is stable and sensitive', () => {
    const rows = central().customers; expect(fingerprint('customers', rows)).toBe(fingerprint('customers', [...rows].reverse())); expect(fingerprint('customers', rows)).not.toBe(fingerprint('customers', rows.slice(1))); expect(fingerprint('customers', [])).toBe('00000000000000');
  });
});
