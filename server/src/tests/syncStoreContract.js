/** Behaviour every sync store must have. Run on the memory store always, and on PostgreSQL when PG_TEST_URL is set. */
function syncStoreContract(name, make) {
  describe(`sync store contract: ${name}`, () => {
    let s;
    const A = '11111111-1111-4111-8111-111111111111'; const B = '22222222-2222-4222-8222-222222222222'; const OP = '33333333-3333-4333-8333-333333333333';
    beforeEach(async () => { s = await make(); });

    it('commits a transaction, and a failing one leaves nothing behind', async () => {
      await s.transaction(async (tx) => { await tx.putRow('customers', A, { rev: 1, cols: { full_name: 'Ali', n: 1.5 }, fk: { x: B }, deleted: false }); await tx.appendChange({ tbl: 'customers', sync_id: A, rev: 1, op: 'insert', cols: { full_name: 'Ali' }, fk: {}, fields: ['full_name'], origin: A, user_id: B }); await tx.setDone(OP, { status: 'applied', rev: 1 }); });
      expect(await s.getRow('customers', A)).toEqual({ rev: 1, cols: { full_name: 'Ali', n: 1.5 }, fk: { x: B }, deleted: false });
      expect(await s.maxSeq()).toBe(1); expect(await s.countRows('customers')).toBe(1); { const l = await s.listRows('customers'); expect(l).toHaveLength(1); expect(l[0]).toMatchObject({ rev: 1 }); expect(typeof l[0].cols).toBe('object'); expect(await s.listRows('invoices')).toEqual([]); }
      await expect(s.transaction(async (tx) => { await tx.putRow('customers', B, { rev: 1, cols: {}, fk: {}, deleted: false }); await tx.appendChange({ tbl: 'customers', sync_id: B, rev: 1, op: 'insert', fields: [] }); throw new Error('boom'); })).rejects.toThrow(/boom/);
      expect(await s.getRow('customers', B)).toBeNull(); expect(await s.maxSeq()).toBe(1); expect(await s.countRows('customers')).toBe(1);
    });

    it('the feed is ordered, paged and keeps what each change carried', async () => {
      await s.transaction(async (tx) => {
        for (let i = 1; i <= 5; i++) await tx.appendChange({ tbl: 'invoices', sync_id: A, rev: i, op: i === 3 ? 'inc' : 'update', cols: i === 3 ? undefined : { n: i }, fk: i === 3 ? undefined : {}, deltas: i === 3 ? { paid_amount: 12.5 } : undefined, fields: i === 3 ? [] : ['n'], origin: B, user_id: A });
      });
      const all = await s.listChanges(0, 100);
      expect(all.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(all[2]).toMatchObject({ op: 'inc', deltas: { paid_amount: 12.5 }, rev: 3, origin: B });
      expect(all[0]).toMatchObject({ op: 'update', cols: { n: 1 }, fields: ['n'] });
      expect((await s.listChanges(2, 2)).map((c) => c.seq)).toEqual([3, 4]);
      expect(await s.listChanges(5, 10)).toEqual([]);
    });

    it('fieldsSince lists the fields touched after a revision', async () => {
      await s.transaction(async (tx) => {
        await tx.appendChange({ tbl: 'customers', sync_id: A, rev: 1, op: 'insert', cols: {}, fk: {}, fields: ['full_name', 'phone'] });
        await tx.appendChange({ tbl: 'customers', sync_id: A, rev: 2, op: 'update', cols: {}, fk: {}, fields: ['phone'] });
        await tx.appendChange({ tbl: 'customers', sync_id: A, rev: 3, op: 'update', cols: {}, fk: {}, fields: ['email'] });
        await tx.appendChange({ tbl: 'customers', sync_id: B, rev: 2, op: 'update', cols: {}, fk: {}, fields: ['other'] });
      });
      const f = await s.transaction((tx) => tx.fieldsSince('customers', A, 1));
      expect(f.flat().sort()).toEqual(['email', 'phone']);
      expect(await s.transaction((tx) => tx.fieldsSince('customers', A, 3))).toEqual([]);
    });

    it('remembers committed operation results and rolls them back with the transaction', async () => {
      expect(await s.transaction((tx) => tx.getDone(OP))).toBeNull();
      await s.transaction((tx) => tx.setDone(OP, { status: 'applied', rev: 4 }));
      expect(await s.transaction((tx) => tx.getDone(OP))).toEqual({ status: 'applied', rev: 4 });
      await expect(s.transaction(async (tx) => { await tx.setDone(B, { status: 'applied' }); throw new Error('x'); })).rejects.toThrow();
      expect(await s.transaction((tx) => tx.getDone(B))).toBeNull();
    });

    it('overlapping transactions are serialised: no lost update, feed numbers stay contiguous', async () => {
      await s.transaction((tx) => tx.putRow('invoices', A, { rev: 1, cols: { paid: 0 }, fk: {}, deleted: false }));
      await Promise.all([1, 2, 3, 4, 5, 6].map(() => s.transaction(async (tx) => {
        const r = await tx.getRow('invoices', A);
        await new Promise((res) => setTimeout(res, 5));                       // a gap in which an unserialised store would interleave
        await tx.putRow('invoices', A, { ...r, rev: r.rev + 1, cols: { paid: r.cols.paid + 10 } });
        await tx.appendChange({ tbl: 'invoices', sync_id: A, rev: r.rev + 1, op: 'inc', deltas: { paid: 10 }, fields: [] });
      })));
      const row = await s.getRow('invoices', A);
      expect(row.cols.paid).toBe(60); expect(row.rev).toBe(7);
      expect((await s.listChanges(0, 100)).map((c) => c.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    });
  });
}
module.exports = { syncStoreContract };
