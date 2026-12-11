function documentStoreContract(name, make) {
  describe(`document store contract: ${name}`, () => {
    let s; const U = '11111111-1111-4111-8111-111111111111'; const V = '22222222-2222-4222-8222-222222222222';
    const id = (n) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`; const hash = (n) => String(n).repeat(64).slice(0, 64);
    const doc = (n, o = {}) => ({ id: id(n), groupId: id(n), version: 1, clientDocId: id(100 + n), uploadedBy: U, name: `f${n}.pdf`, mime: 'application/pdf', size: 10 + n, sha256: hash(n), storageKey: `ab/cd/${id(n)}`, module: 'travellers', recordRef: 'T-1', ...o });
    beforeEach(async () => { s = await make(); });
    it('stores a document and finds it again', async () => {
      const r = await s.insert(doc(1)); expect(r.duplicate).toBeNull(); expect(r.doc).toMatchObject({ id: id(1), name: 'f1.pdf', version: 1, size: 11, deletedAt: null }); expect(r.doc.createdAt).toBeTruthy();
      expect((await s.get(id(1))).sha256).toBe(hash(1)); expect(await s.get(id(9))).toBeFalsy(); expect((await s.findByClientId(U, id(101))).id).toBe(id(1)); expect(await s.findByClientId(V, id(101))).toBeFalsy();
    });
    it('the same upload sent twice (same person + client id) is one document', async () => {
      await s.insert(doc(1)); const again = await s.insert(doc(2, { clientDocId: id(101) })); expect(again.duplicate).toBe('client'); expect(again.doc.id).toBe(id(1));
      expect((await s.listForRecord('travellers', 'T-1')).length).toBe(1);
    });
    it('the same bytes on the same record is one document; the same bytes on another record is fine', async () => {
      await s.insert(doc(1)); const dup = await s.insert(doc(2, { sha256: hash(1) })); expect(dup.duplicate).toBe('content'); expect(dup.doc.id).toBe(id(1));
      expect((await s.insert(doc(3, { sha256: hash(1), recordRef: 'T-2' }))).duplicate).toBeNull(); expect((await s.findByContent('travellers', 'T-1', hash(1))).id).toBe(id(1));
    });
    it('versions: a new version joins the group; listing shows the newest, or all when asked', async () => {
      await s.insert(doc(1)); expect(await s.latestVersion(id(1))).toBe(1);
      await s.insert(doc(2, { groupId: id(1), version: 2, name: 'f1-v2.pdf' })); expect(await s.latestVersion(id(1))).toBe(2);
      expect((await s.listForRecord('travellers', 'T-1')).map((d) => d.name)).toEqual(['f1-v2.pdf']); expect((await s.listForRecord('travellers', 'T-1', { includeVersions: true })).map((d) => d.version)).toEqual([1, 2]);
      await expect(s.insert(doc(3, { groupId: id(1), version: 2 }))).rejects.toThrow();
    });
    it('delete hides a document but keeps the record, and lets the same bytes be uploaded again', async () => {
      await s.insert(doc(1)); const d = await s.markDeleted(id(1), V); expect(d).toMatchObject({ deletedBy: V }); expect(d.deletedAt).toBeTruthy(); expect(await s.markDeleted(id(1), V)).toBeFalsy();
      expect(await s.listForRecord('travellers', 'T-1')).toEqual([]); expect((await s.listForRecord('travellers', 'T-1', { includeDeleted: true, includeVersions: true })).length).toBe(1);
      expect((await s.insert(doc(2, { sha256: hash(1) }))).duplicate).toBeNull();
    });
    it('changes since a revision (new and deleted), limited to the modules asked for, with paging', async () => {
      await s.insert(doc(1)); await s.insert(doc(2, { module: 'chat', recordRef: 'conv' })); await s.insert(doc(3)); await s.markDeleted(id(1), U);
      const all = await s.changesSince(0, null); expect(all.documents.map((d) => d.id)).toEqual([id(2), id(3), id(1)]); expect(all.documents[2].deletedAt).toBeTruthy();
      expect((await s.changesSince(0, ['travellers'])).documents.map((d) => d.id)).toEqual([id(3), id(1)]); expect((await s.changesSince(all.documents[1].revSeq, null)).documents.map((d) => d.id)).toEqual([id(1)]);
      expect(await s.changesSince(0, null, 2)).toMatchObject({ more: true });
    });
  });
}
module.exports = { documentStoreContract };
