function chatStoreContract(name, make) {
  describe(`chat store contract: ${name}`, () => {
    let s; let T; const A = '11111111-1111-4111-8111-111111111111'; const B = '22222222-2222-4222-8222-222222222222'; const C = '33333333-3333-4333-8333-333333333333';
    const cid = (n) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`; const mid = (n) => `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, '0')}`; const cmid = (n) => `eeeeeeee-eeee-4eee-8eee-${String(n).padStart(12, '0')}`;
    const send = (n, o = {}) => s.insertMessage({ id: mid(n), conversationId: cid(1), senderId: A, clientMsgId: cmid(n), body: `hello ${n}`, ...o });
    beforeEach(async () => { s = await make(); await s.createConversation({ id: cid(1), kind: 'direct', directKey: `${A}:${B}`, createdBy: A, members: [{ userId: A }, { userId: B }] }); });

    it('a direct conversation is unique per pair; a group has members with roles', async () => {
      const again = await s.createConversation({ id: cid(9), kind: 'direct', directKey: `${A}:${B}`, createdBy: B, members: [{ userId: A }, { userId: B }] });
      expect(again.created).toBe(false); expect(again.conversation.id).toBe(cid(1));
      const g = await s.createConversation({ id: cid(2), kind: 'group', name: 'Accounts', createdBy: A, onlyAdminsPost: true, retentionDays: 90, members: [{ userId: A, role: 'admin' }, { userId: B }] });
      expect(g.created).toBe(true); expect(g.conversation).toMatchObject({ kind: 'group', name: 'Accounts', onlyAdminsPost: true, retentionDays: 90, archived: false });
      expect(g.conversation.members.map((m) => [m.userId, m.role])).toEqual([[A, 'admin'], [B, 'member']]);
      expect((await s.listConversationsFor(B)).map((c) => c.id).sort()).toEqual([cid(1), cid(2)].sort()); expect(await s.listConversationsFor(C)).toEqual([]);
      expect((await s.listGroups()).map((c) => c.name)).toEqual(['Accounts']);
    });
    it('members: add (without old messages counting as unread), change role, remove', async () => {
      await send(1); await s.addMember(cid(1), C);
      expect((await s.unreadCounts(C))[cid(1)]).toBe(0); await send(2); expect((await s.unreadCounts(C))[cid(1)]).toBe(1);
      await s.setMemberRole(cid(1), C, 'admin'); expect((await s.getConversation(cid(1))).members.find((m) => m.userId === C).role).toBe('admin');
      await s.removeMember(cid(1), C); expect(await s.listConversationsFor(C)).toEqual([]);
    });
    it('messages are idempotent per sender + client id; keep emoji and Urdu intact; page forwards and backwards', async () => {
      const a = await send(1, { body: 'Salam 👋 سلام ✈️' }); expect(a.duplicate).toBe(false);
      const b = await send(1, { id: mid(77) }); expect(b.duplicate).toBe(true); expect(b.message.id).toBe(mid(1));
      for (const n of [2, 3, 4]) await send(n);
      const all = await s.listMessages(cid(1), {}); expect(all.messages.map((m) => m.id)).toEqual([mid(1), mid(2), mid(3), mid(4)]); expect(all.messages[0].body).toBe('Salam 👋 سلام ✈️');
      const p = await s.listMessages(cid(1), { limit: 2 }); expect(p.messages.map((m) => m.id)).toEqual([mid(3), mid(4)]); expect(p.more).toBe(true);
      expect((await s.listMessages(cid(1), { limit: 2, beforeSeq: p.messages[0].seq })).messages.map((m) => m.id)).toEqual([mid(1), mid(2)]);
      expect((await s.listMessages(cid(1), { afterSeq: a.message.seq })).messages.map((m) => m.id)).toEqual([mid(2), mid(3), mid(4)]);
    });
    it('the same client id from a different sender is a different message', async () => {
      await send(1); const o = await s.insertMessage({ id: mid(5), conversationId: cid(1), senderId: B, clientMsgId: cmid(1), body: 'mine' }); expect(o.duplicate).toBe(false);
    });
    it('reply, forward and booking reference are stored; every change bumps the revision so a reconnecting device finds it', async () => {
      const a = await send(1, { ref: { type: 'booking', id: 'BK-1025', label: 'Ali Raza - Umrah' } }); await send(2, { replyTo: mid(1), forwardedFrom: mid(77) });
      const l = (await s.listMessages(cid(1), {})).messages; expect(l[0].ref).toEqual({ type: 'booking', id: 'BK-1025', label: 'Ali Raza - Umrah' }); expect(l[1]).toMatchObject({ replyTo: mid(1), forwardedFrom: mid(77) });
      const base = (await s.syncSince(B, 0)).messages; expect(base.map((m) => m.id)).toEqual([mid(1), mid(2)]);
      const upd = await s.updateMessage(mid(1), { body: 'changed', editedAt: '2026-12-04T10:00:00.000Z' });
      const sync = await s.syncSince(B, base[1].revSeq); expect(sync.messages.map((m) => m.id)).toEqual([mid(1)]); expect(sync.messages[0].body).toBe('changed'); expect(upd.revSeq).toBeGreaterThan(base[1].revSeq);
      expect((await s.syncSince(C, 0)).messages).toEqual([]);                              // not a member: nothing
      expect((await s.syncSince(B, 0, 1))).toMatchObject({ more: true }); void a;
    });
    it('edit history, soft delete and pins', async () => {
      await send(1); await s.addEdit(mid(1), 'hello 1', '2026-12-04T10:00:00.000Z'); await s.addEdit(mid(1), 'hello 1b', '2026-12-04T10:05:00.000Z');
      expect((await s.listEdits(mid(1))).map((e) => e.oldBody)).toEqual(['hello 1', 'hello 1b']);
      await s.updateMessage(mid(1), { pinnedAt: '2026-12-04T11:00:00.000Z', pinnedBy: B }); expect((await s.pinned(cid(1))).map((m) => m.id)).toEqual([mid(1)]);
      await s.updateMessage(mid(1), { deletedAt: '2026-12-04T12:00:00.000Z', deletedBy: A }); expect(await s.pinned(cid(1))).toEqual([]);
      expect((await s.getMessage(mid(1))).deletedBy).toBe(A); expect(await s.getMessage(mid(99))).toBeFalsy();
    });
    it('unread counts, read receipts that never go backwards, mark unread, delivery', async () => {
      const m1 = (await send(1)).message; const m2 = (await send(2)).message; await s.insertMessage({ id: mid(3), conversationId: cid(1), senderId: B, clientMsgId: cmid(3), body: 'from B' });
      expect(await s.unreadCounts(B)).toEqual({ [cid(1)]: 2 }); expect(await s.unreadCounts(A)).toEqual({ [cid(1)]: 1 });
      await s.setDelivered(cid(1), B, m1.seq); let b = (await s.getConversation(cid(1))).members.find((m) => m.userId === B); expect(b.deliveredSeq).toBe(m1.seq); expect(b.readSeq).toBe(0);
      await s.setRead(cid(1), B, m2.seq); b = (await s.getConversation(cid(1))).members.find((m) => m.userId === B); expect(b).toMatchObject({ lastReadSeq: m2.seq, readSeq: m2.seq, deliveredSeq: m2.seq }); expect(await s.unreadCounts(B)).toEqual({ [cid(1)]: 0 });
      await s.setUnreadMarker(cid(1), B, m1.seq); b = (await s.getConversation(cid(1))).members.find((m) => m.userId === B);
      expect(b.lastReadSeq).toBe(m1.seq); expect(b.readSeq).toBe(m2.seq); expect((await s.unreadCounts(B))[cid(1)]).toBe(1);   // m2 is unread again for B, the sender still sees it as read
      await s.setDelivered(cid(1), B, 1); expect((await s.getConversation(cid(1))).members.find((m) => m.userId === B).deliveredSeq).toBe(m2.seq);
      await s.updateMessage(mid(2), { deletedAt: '2026-12-04T12:00:00.000Z', deletedBy: A }); expect((await s.unreadCounts(B))[cid(1)]).toBe(0);
    });
    it('last message per conversation and search (only inside the person\'s own conversations, never deleted messages)', async () => {
      await send(1, { body: 'Passport for Ali' }); await send(2, { body: 'Visa pending' });
      await s.createConversation({ id: cid(2), kind: 'direct', directKey: `${B}:${C}`, createdBy: B, members: [{ userId: B }, { userId: C }] });
      await s.insertMessage({ id: mid(8), conversationId: cid(2), senderId: B, clientMsgId: cmid(8), body: 'secret passport talk' });
      expect((await s.lastMessages([cid(1), cid(2)]))[cid(1)].id).toBe(mid(2));
      expect((await s.search(A, 'PASSPORT')).map((m) => m.id)).toEqual([mid(1)]); expect((await s.search(B, 'passport')).map((m) => m.id)).toEqual([mid(8), mid(1)]);
      expect((await s.search(B, 'passport', { conversationId: cid(2) })).map((m) => m.id)).toEqual([mid(8)]);
      await s.updateMessage(mid(1), { deletedAt: '2026-12-04T12:00:00.000Z', deletedBy: A }); expect((await s.search(A, 'passport')).map((m) => m.id)).toEqual([]);
      expect(await s.search(A, "'; drop table chat_messages;--")).toEqual([]);
      expect((await s.search(A, '100%')).length).toBe(0);
    });
    it('reports: one per reporter and message, list by status, resolve once', async () => {
      await send(1); const r = { id: cid(50), messageId: mid(1), reporterId: B, reason: 'abusive' };
      expect(await s.addReport(r)).toBe(true); expect(await s.addReport({ ...r, id: cid(51) })).toBe(false);
      expect((await s.listReports('open')).map((x) => x.id)).toEqual([cid(50)]); expect(await s.resolveReport(cid(50), A, 'handled')).toBe(true); expect(await s.resolveReport(cid(50), A, 'again')).toBe(false);
      expect(await s.listReports('open')).toEqual([]); expect((await s.listReports('resolved'))[0]).toMatchObject({ resolvedBy: A, note: 'handled' });
    });
    it('retention removes only messages older than the cut-off, and settings round-trip', async () => {
      await send(1); expect(await s.pruneConversation(cid(1), '2000-01-01T00:00:00.000Z')).toBe(0);
      expect(await s.pruneConversation(cid(1), '2999-01-01T00:00:00.000Z')).toBe(1); expect((await s.listMessages(cid(1), {})).messages).toEqual([]);
      expect(await s.getSettings()).toBeNull(); await s.setSettings({ staffDirectMessages: false }); expect(await s.getSettings()).toEqual({ staffDirectMessages: false });
    });
  });
}
module.exports = { chatStoreContract };
