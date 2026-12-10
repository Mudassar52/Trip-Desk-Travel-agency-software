const crypto = require('crypto');
const { createMemoryStore } = require('../database/memoryStore');
const { createMemorySyncStore } = require('../sync/memorySyncStore');
const { createAuthService } = require('../services/authService');
const { createSyncService } = require('../sync/syncService');
const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');
const { applyBatch } = require('../sync/syncCore');

const FAST = { N: 1024, r: 8, p: 1 };
const id = () => crypto.randomUUID();
const op = (o) => ({ op_id: id(), base_rev: 0, ...o });
const ins = (tbl, sync_id, cols, fk = {}) => op({ op: 'insert', tbl, sync_id, payload: { cols, fk } });
const upd = (tbl, sync_id, cols, changed, base_rev, fk = {}) => op({ op: 'update', tbl, sync_id, payload: { cols, fk }, changed, base_rev });
const inc = (tbl, sync_id, deltas) => op({ op: 'inc', tbl, sync_id, deltas });
const del = (tbl, sync_id, base_rev) => op({ op: 'delete', tbl, sync_id, base_rev });

describe('server sync (production rules on the in-memory store)', () => {
  let users; let auth; let store; let sync; let P; let T;
  const P_ = async (name) => { const r = await auth.login({ username: name, password: 'Correct-Pass-1', device: { id: P_.dev[name] } }); return auth.authenticate(r.accessToken); };
  P_.dev = { owner: id(), officer: id(), manager: id(), accountant: id(), readonly: id() };
  const push = async (who, ops, hooks) => (await sync.push(P[who], { ops }, hooks)).results;
  const customer = async (who = 'owner', name = 'Ali') => { const sid = id(); const r = await push(who, [ins('customers', sid, { full_name: name })]); expect(r[0].status).toBe('applied'); return sid; };

  beforeEach(async () => {
    T = Date.parse('2026-12-01T09:00:00Z');
    users = createMemoryStore(); auth = createAuthService({ store: users, now: () => T, config: { jwtSecret: 's'.repeat(48), hashParams: FAST } });
    const roles = await seedRoles(users);
    const mk = (u, r) => users.createUser({ username: u, fullName: u, roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('officer', 'Booking Officer'); await mk('manager', 'Manager'); await mk('accountant', 'Accountant'); await mk('readonly', 'Read Only Staff');
    store = createMemorySyncStore(); sync = createSyncService({ store, auth });
    P = {}; for (const n of Object.keys(P_.dev)) P[n] = await P_(n);
  });

  it('insert -> applied at revision 1; the same operation id again is a duplicate and creates nothing', async () => {
    const o = ins('customers', id(), { full_name: 'Ali Raza' });
    const a = await push('officer', [o]); const b = await push('officer', [o]);
    expect(a[0]).toEqual({ op_id: o.op_id, status: 'applied', rev: 1 });
    expect(b[0].status).toBe('duplicate'); expect(b[0].rev).toBe(1);
    expect(await store.countRows('customers')).toBe(1);
  });

  it('rejects malformed input and writes nothing: bad ids, unknown table/operation, odd values, absurd amounts', async () => {
    const good = id();
    const cases = [
      ins('customers', 'not-a-uuid', { full_name: 'x' }), ins('nope', good, { full_name: 'x' }), { ...ins('customers', good, { full_name: 'x' }), op: 'drop' },
      ins('customers', good, { 'bad key; DROP': 1 }), ins('customers', good, { full_name: { nested: true } }), ins('customers', good, { full_name: 'x'.repeat(30000) }),
      ins('customers', good, { full_name: 'x' }, { salesperson_id: 'nope' }), inc('invoices', good, { paid_amount: Number.POSITIVE_INFINITY }), inc('invoices', good, { paid_amount: 1e15 }), inc('invoices', good, {}),
      { op_id: 'x', op: 'insert' }, null, 'string'
    ];
    for (const c of cases) expect((await push('owner', [c]))[0].status).toBe('rejected');
    expect(await store.maxSeq()).toBe(0);
    await expect(sync.push(P.owner, { ops: [] })).rejects.toThrow(/non-empty/);
    await expect(sync.push(P.owner, { ops: new Array(501).fill(ins('customers', good, { full_name: 'x' })) })).rejects.toThrow(/At most 500/);
  });

  it('permissions are enforced from the server\'s own data', async () => {
    const sid = id();
    expect((await push('readonly', [ins('customers', sid, { full_name: 'x' })]))[0].error).toMatch(/permission/);
    expect((await push('officer', [ins('customers', sid, { full_name: 'x' })]))[0].status).toBe('applied');
    expect((await push('officer', [ins('bank_accounts', id(), { account_name: 'Meezan' })]))[0].status).toBe('rejected');   // officers cannot create accounts
    expect((await push('accountant', [ins('bank_accounts', id(), { account_name: 'Meezan' })]))[0].status).toBe('applied');
    expect((await push('officer', [del('customers', sid, 1)]))[0].status).toBe('rejected');      // booking officer has no delete right
  });

  it('a payment-taker may send the side effects of a payment without owning the Ledger or Accounts modules', async () => {
    const cust = await customer(); const bank = id(); const sidInv = id(); const pay = id();
    await push('owner', [ins('bank_accounts', bank, { account_name: 'M', current_balance: 0 }), ins('invoices', sidInv, { total: 1000, status: 'Unpaid' }, { customer_id: cust })]);
    const r = await push('officer', [ins('payments', pay, { amount: 400, account_type: 'Bank' }, { customer_id: cust, invoice_id: sidInv, account_id: bank }), inc('invoices', sidInv, { paid_amount: 400 }), inc('bank_accounts', bank, { current_balance: 400 }), ins('ledger_entries', id(), { debit: 0, credit: 400 }, { customer_id: cust }), ins('account_transactions', id(), { amount: 400 }, { account_id: bank })]);
    expect(r.map((x) => x.status)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied']);
  });

  it('financial rows are insert-only; a payment needs a positive amount and a known customer', async () => {
    const cust = await customer(); const pay = id();
    await push('accountant', [ins('payments', pay, { amount: 100 }, { customer_id: cust })]);
    expect((await push('accountant', [upd('payments', pay, { amount: 1 }, ['amount'], 1)]))[0].error).toMatch(/never edited/);
    expect((await push('owner', [del('payments', pay, 1)]))[0].error).toMatch(/never edited/);
    expect((await push('accountant', [ins('payments', id(), { amount: 0 }, { customer_id: cust })]))[0].error).toMatch(/greater than zero/);
    expect((await push('accountant', [ins('payments', id(), { amount: 5 }, { customer_id: id() })]))[0].error).toMatch(/Unknown customer/);
    expect((await push('accountant', [ins('payments', id(), { amount: 5 }, {})]))[0].error).toMatch(/needs a customer/);
  });

  it('field edits: disjoint fields merge, the same field conflicts, delete-vs-edit conflicts, and keep-mine can revive', async () => {
    const sid = await customer();
    expect((await push('owner', [upd('customers', sid, { full_name: 'Ali', phone: '1' }, ['phone'], 1)]))[0].rev).toBe(2);
    const merged = (await push('manager', [upd('customers', sid, { full_name: 'Ali', email: 'e' }, ['email'], 1)]))[0];
    expect(merged.status).toBe('applied'); expect(merged.merged).toBe(true); expect(merged.row.cols).toEqual({ full_name: 'Ali', phone: '1', email: 'e' });
    const clash = (await push('manager', [upd('customers', sid, { full_name: 'Ali', phone: '2' }, ['phone'], 1)]))[0];
    expect(clash).toMatchObject({ status: 'conflict', kind: 'same_field', fields: ['phone'] });
    expect((await push('owner', [del('customers', sid, 1)]))[0].kind).toBe('edited_elsewhere');
    expect((await push('owner', [del('customers', sid, 3)]))[0].status).toBe('applied');
    expect((await push('owner', [upd('customers', sid, { full_name: 'x' }, ['full_name'], 3)]))[0].kind).toBe('deleted_elsewhere');
    expect((await push('owner', [ins('customers', sid, { full_name: 'Back' })]))[0].status).toBe('applied');
    expect((await store.getRow('customers', sid)).cols.full_name).toBe('Back');
  });

  it('counters: deltas add up in any order, a repeated operation counts once, and a decimal total stays exact', async () => {
    const sid = id(); await push('owner', [ins('invoices', sid, { total: 1000, paid_amount: 20 }, {})]);
    const a = inc('invoices', sid, { paid_amount: 100.1 }); const b = inc('invoices', sid, { paid_amount: 50.2 });
    await push('accountant', [b]); await push('accountant', [a]); await push('accountant', [a]);
    expect((await store.getRow('invoices', sid)).cols.paid_amount).toBe(170.3);
    expect((await push('owner', [inc('invoices', id(), { paid_amount: 1 })]))[0].kind).toBe('deleted_elsewhere');   // no such record
  });

  it('a batch is atomic: a fault before commit leaves nothing behind and the retry applies everything once', async () => {
    const ops = [1, 2, 3].map((i) => ins('customers', id(), { full_name: `C${i}` }));
    await expect(sync.push(P.owner, { ops }, { beforeCommit: async () => { throw new Error('disk full'); } })).rejects.toThrow(/disk full/);
    expect(await store.maxSeq()).toBe(0); expect(await store.countRows('customers')).toBe(0);
    expect((await push('owner', ops)).map((r) => r.status)).toEqual(['applied', 'applied', 'applied']);
  });

  it('the origin of a change is the device in the verified session, not one the client names', async () => {
    const sid = id(); const o = { ...ins('customers', sid, { full_name: 'Who' }), device_id: 'attacker-device' };
    await push('officer', [o]);
    const c = (await sync.pull(P.owner, { since: 0 })).changes[0];
    expect(c.origin).toBe(P_.dev.officer);
  });

  it('pull: returns changes in order, pages with hasMore, and the cursor advances', async () => {
    for (let i = 0; i < 5; i++) await customer('owner', `C${i}`);
    const p1 = await sync.pull(P.owner, { since: 0, limit: 2 });
    expect(p1.changes.map((c) => c.seq)).toEqual([1, 2]); expect(p1.hasMore).toBe(true); expect(p1.seq).toBe(2);
    const p3 = await sync.pull(P.owner, { since: 4, limit: 2 });
    expect(p3.changes.map((c) => c.seq)).toEqual([5]); expect(p3.hasMore).toBe(false);
    expect((await sync.pull(P.owner, { since: 'junk' })).changes.length).toBe(5);
    expect((await sync.pull(P.owner, { since: 5 })).changes).toEqual([]);
  });

  it('pull hides tables a person may not view, but the cursor still moves past them', async () => {
    const cust = await customer();
    await push('accountant', [ins('ledger_entries', id(), { debit: 10, credit: 0 }, { customer_id: cust })]);
    const o = await sync.pull(P.officer, { since: 0 });                                   // booking officers have no ledger view
    expect(o.changes.map((c) => c.tbl)).toEqual(['customers']); expect(o.seq).toBe(2);
    expect((await sync.pull(P.accountant, { since: 0 })).changes.map((c) => c.tbl)).toEqual(['customers', 'ledger_entries']);
  });

  it('pull tells which tables the person may read, and can return the history of just some of them (catch-up after a new permission)', async () => {
    const cust = await customer();
    await push('accountant', [ins('ledger_entries', id(), { debit: 10, credit: 0 }, { customer_id: cust }), ins('ledger_entries', id(), { debit: 0, credit: 4 }, { customer_id: cust })]);
    const o = await sync.pull(P.officer, { since: 0 });
    expect(o.visible).toContain('customers'); expect(o.visible).not.toContain('ledger_entries');
    expect((await sync.pull(P.accountant, { since: 0 })).visible).toContain('ledger_entries');
    const only = await sync.pull(P.accountant, { since: 0, tables: ['ledger_entries'] });
    expect(only.changes.map((c) => c.tbl)).toEqual(['ledger_entries', 'ledger_entries']);
    // asking for a table you may not read returns nothing (and reveals nothing)
    const denied = await sync.pull(P.officer, { since: 0, tables: ['ledger_entries'] });
    expect(denied.changes).toEqual([]);
  });

  it('cost / profit / supplier fields are removed from what a person without the capability receives or sends', async () => {
    const bk = id(); const sup = id();
    await push('owner', [ins('bookings', bk, { booking_code: 'BK-1', total_price: 500, cost_price: 300, profit: 200, status: 'Confirmed' }, {})]);
    const officerView = (await sync.pull(P.officer, { since: 0 })).changes.find((c) => c.tbl === 'bookings').cols;
    expect(officerView).toEqual({ booking_code: 'BK-1', total_price: 500, status: 'Confirmed' });
    const managerView = (await sync.pull(P.manager, { since: 0 })).changes.find((c) => c.tbl === 'bookings').cols;
    expect(managerView.cost_price).toBe(300); expect(managerView.profit).toBe(200);
    // the officer cannot write them either; an edit of only hidden fields changes nothing
    const r = await push('officer', [upd('bookings', bk, { cost_price: 1, profit: 999 }, ['cost_price', 'profit'], 1)]);
    expect(r[0].note).toMatch(/no visible fields/);
    expect((await store.getRow('bookings', bk)).cols.cost_price).toBe(300);
    const r2 = await push('officer', [ins('bookings', sup, { booking_code: 'BK-2', cost_price: 5 }, {})]);
    expect(r2[0].status).toBe('applied'); expect((await store.getRow('bookings', sup)).cols.cost_price).toBeUndefined();
  });

  it('the HTTP routes: authentication required, input checked, rate limited, one endpoint pair only', async () => {
    const d = createDispatcher({ auth, store: users, syncService: sync, config: { requireHttps: false, loginRatePerMinute: 100, syncRatePerMinute: 4, hashParams: FAST, jwtSecret: 's'.repeat(48) }, now: () => T });
    const login = (await auth.login({ username: 'officer', password: 'Correct-Pass-1', device: { id: id() } })).accessToken;
    const call = (path, body, token = login) => d.dispatch({ method: 'POST', path, body, ip: '1.1.1.1', headers: token ? { authorization: `Bearer ${token}` } : {} });
    expect((await call('/api/sync/push', { ops: [] }, null)).status).toBe(401);
    expect((await call('/api/sync/push', { ops: [] })).status).toBe(400);
    const ok = await call('/api/sync/push', { ops: [ins('customers', id(), { full_name: 'Http' })] });
    expect(ok.status).toBe(200); expect(ok.body.results[0].status).toBe('applied');
    expect((await call('/api/sync/pull', { since: 0 })).body.changes.length).toBe(1);
    expect((await call('/api/sync/pull', { since: 0 })).status).toBe(200);
    const limited = await call('/api/sync/pull', { since: 0 });
    expect(limited.status).toBe(429); expect(limited.headers['Retry-After']).toBeTruthy();
  });
});

// The production rules and the desktop's executable spec must agree: replay the same seeded random operation streams through both.
describe('parity with the desktop reference server', () => {
  let Ref = null; try { ({ ReferenceServer: Ref } = require('../../../electron/services/sync/syncReferenceServer')); } catch (_) { /* server deployed alone */ }
  const rng = (seed) => () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

  it('same results and same final data over 300 random operations from 3 devices', async () => {
    if (!Ref) return;
    const r = rng(20261201);
    const ref = new Ref(); const store = createMemorySyncStore();
    const ctx = { access: { canWrite: () => true }, deviceId: 'x', userId: 'u' };
    const customers = Array.from({ length: 4 }, () => id()); const invoices = Array.from({ length: 2 }, () => id());
    const known = new Map(); let mismatches = [];
    const pick = (a) => a[Math.floor(r() * a.length)];
    for (let i = 0; i < 300; i++) {
      const dev = pick(['d1', 'd2', 'd3']); const roll = r();
      let o;
      if (roll < 0.25) { const sid = pick(customers); o = ins('customers', sid, { full_name: `N${i}`, phone: String(i) }); }
      else if (roll < 0.55) { const sid = pick(customers); const f = pick(['phone', 'email', 'full_name']); const rev = known.get(sid) || 0; o = upd('customers', sid, { full_name: 'F', phone: String(i), email: `e${i}`, [f]: `v${i}` }, [f], Math.max(0, rev - Math.floor(r() * 3))); }
      else if (roll < 0.7) { const sid = pick(invoices); o = r() < 0.5 ? ins('invoices', sid, { total: 100, paid_amount: 0 }) : inc('invoices', sid, { paid_amount: Math.round(r() * 5000) / 100 }); }
      else if (roll < 0.8) { o = del('customers', pick(customers), known.get(pick(customers)) || 0); }
      else if (roll < 0.95) { o = ins('payments', id(), { amount: r() < 0.1 ? 0 : 10 + i }, { customer_id: pick(customers) }); }
      else { o = upd('payments', id(), { amount: 1 }, ['amount'], 1); }
      if (r() < 0.15) o = { ...o, op_id: pick(['11111111-1111-4111-8111-111111111111']) };           // a repeated op id now and then
      const a = ref.push({ device_id: dev, user: null, ops: [o] }).results[0];
      const b = (await applyBatch(store, [o], ctx)).results[0];
      if (b.status === 'applied' && o.tbl !== 'payments') known.set(o.sync_id, b.rev);
      if (a.status !== b.status || (a.status !== 'rejected' && a.rev !== b.rev) || a.kind !== b.kind) mismatches.push({ i, op: o.op, tbl: o.tbl, ref: a, prod: b });
    }
    expect(mismatches).toEqual([]);
    for (const t of ['customers', 'invoices']) for (const sid of [...customers, ...invoices]) {
      const x = ref.get(t, sid); const y = await store.getRow(t, sid);
      expect(!!x).toBe(!!y); if (x && y) { expect(x.cols).toEqual(y.cols); expect(!!x.deleted).toBe(!!y.deleted); expect(x.rev).toBe(y.rev); }
    }
  });
});
