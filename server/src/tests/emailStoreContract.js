function emailStoreContract(name, make) {
  describe(`email store contract: ${name}`, () => {
    let s; const U = '11111111-1111-4111-8111-111111111111'; const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001'; const id = (n) => `bbbbbbbb-bbbb-4bbb-8bbb-${String(n).padStart(12, '0')}`; const cid = (n) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
    const acct = (o = {}) => ({ id: A1, provider: 'gmail', label: 'Main', email: 'Office@Agency.com', senderName: 'Agency', scopes: ['gmail.send'], connectedBy: U, refreshTokenEnc: 'v1:enc', ...o });
    const msg = (n, o = {}) => ({ id: id(n), accountId: A1, fromEmail: 'office@agency.com', to: ['ali@example.com'], subject: `Subject ${n}`, bodyHtml: '<p>Hi</p>', status: 'Queued', clientEmailId: cid(n), createdBy: U, ...o });
    beforeEach(async () => { s = await make(); await s.createAccount(acct()); });

    it('accounts: create, read, update, list; the same address twice on one provider is refused, a disconnected one can be re-added', async () => {
      const a = await s.getAccount(A1); expect(a).toMatchObject({ provider: 'gmail', email: 'Office@Agency.com', status: 'connected', inboxEnabled: false, scopes: ['gmail.send'], refreshTokenEnc: 'v1:enc' });
      await expect(s.createAccount(acct({ id: id(50), email: 'office@agency.com' }))).rejects.toThrow(); await s.createAccount(acct({ id: id(51), provider: 'outlook' }));
      const u = await s.updateAccount(A1, { status: 'needs_reauth', lastError: 'revoked', lastErrorAt: '2026-12-04T10:00:00.000Z', inboxEnabled: true, scopes: ['gmail.send', 'gmail.readonly'] });
      expect(u).toMatchObject({ status: 'needs_reauth', inboxEnabled: true, lastError: 'revoked' }); expect(u.scopes).toEqual(['gmail.send', 'gmail.readonly']);
      await s.updateAccount(A1, { status: 'disconnected', refreshTokenEnc: null }); expect((await s.getAccount(A1)).refreshTokenEnc).toBeNull(); await s.createAccount(acct({ id: id(52) }));
      expect((await s.listAccounts()).length).toBe(3); expect(await s.getAccount(id(99))).toBeFalsy();
    });
    it('sign-in state is single use and expires', async () => {
      await s.createState({ id: 'h1', userId: U, provider: 'gmail', accountId: null, verifier: 'v', scopes: ['gmail.send'], expiresAt: '2026-12-04T10:10:00.000Z' });
      expect(await s.consumeState('h1', '2026-12-04T10:11:00.000Z')).toBeNull(); expect((await s.consumeState('h1', '2026-12-04T10:05:00.000Z'))).toMatchObject({ userId: U, verifier: 'v', provider: 'gmail', scopes: ['gmail.send'] });
      expect(await s.consumeState('h1', '2026-12-04T10:05:01.000Z')).toBeNull(); expect(await s.consumeState('nope', '2026-12-04T10:05:00.000Z')).toBeNull();
    });
    it('messages: idempotent per person + client id; lists newest first with filters and a cursor', async () => {
      const a = await s.insertMessage(msg(1, { relatedBooking: 'BK-1', relatedCustomer: 'C-1', cc: ['x@y.com'], attachments: [{ id: 'd1', name: 'q.pdf' }] })); expect(a.duplicate).toBe(false); expect(a.message).toMatchObject({ status: 'Queued', retryCount: 0, to: ['ali@example.com'], cc: ['x@y.com'], bcc: [], attachments: [{ id: 'd1', name: 'q.pdf' }] });
      expect((await s.insertMessage(msg(9, { clientEmailId: cid(1), subject: 'other' }))).duplicate).toBe(true);
      await s.insertMessage(msg(2, { relatedBooking: 'BK-2' })); await s.insertMessage(msg(3, { status: 'Failed', to: ['sara@example.com'] }));
      expect((await s.listMessages({})).messages.map((m) => m.id)).toEqual([id(3), id(2), id(1)]); expect((await s.listMessages({ relatedBooking: 'BK-1' })).messages.map((m) => m.id)).toEqual([id(1)]);
      expect((await s.listMessages({ status: 'Failed' })).messages.map((m) => m.id)).toEqual([id(3)]); expect((await s.listMessages({ q: 'SARA' })).messages.map((m) => m.id)).toEqual([id(3)]); expect((await s.listMessages({ q: '100%' })).messages).toEqual([]);
      const p = await s.listMessages({ limit: 2 }); expect(p.nextBefore).not.toBeNull(); expect((await s.listMessages({ limit: 2, before: p.nextBefore })).messages.map((m) => m.id)).toEqual([id(1)]);
      expect((await s.listMessages({ createdBy: '99999999-9999-4999-8999-999999999999' })).messages).toEqual([]);
    });
    it('claim is atomic: only one caller can take a message for sending', async () => {
      await s.insertMessage(msg(1)); const [a, b] = await Promise.all([s.claim(id(1), ['Queued']), s.claim(id(1), ['Queued'])]); expect([a, b].filter(Boolean)).toHaveLength(1);
      expect((await s.getMessage(id(1))).status).toBe('Sending'); expect(await s.claim(id(1), ['Queued', 'Failed'])).toBeNull();
    });
    it('update, due-for-retry (only Failed ones whose time has come), logs', async () => {
      await s.insertMessage(msg(1)); await s.insertMessage(msg(2)); await s.insertMessage(msg(3));
      await s.updateMessage(id(1), { status: 'Failed', retryCount: 1, errorCode: 'RATE_LIMIT', errorMessage: 'slow down', nextRetryAt: '2026-12-04T10:00:00.000Z' }); await s.updateMessage(id(2), { status: 'Failed', nextRetryAt: '2026-12-04T12:00:00.000Z' }); await s.updateMessage(id(3), { status: 'Failed', nextRetryAt: null });
      expect((await s.dueForRetry('2026-12-04T10:30:00.000Z')).map((m) => m.id)).toEqual([id(1)]); expect((await s.getMessage(id(1)))).toMatchObject({ errorCode: 'RATE_LIMIT', retryCount: 1 });
      const sent = await s.updateMessage(id(1), { status: 'Sent', providerMessageId: 'gm-1', sentAt: '2026-12-04T10:31:00.000Z', nextRetryAt: null }); expect(sent).toMatchObject({ status: 'Sent', providerMessageId: 'gm-1', sentAt: '2026-12-04T10:31:00.000Z' }); expect(await s.dueForRetry('2027-01-01T00:00:00.000Z')).toHaveLength(1);
      await s.addLog(id(1), 'info', 'attempt', 'try 1'); await s.addLog(id(1), 'error', 'failed', 'x'); expect((await s.listLogs(id(1))).map((l) => [l.level, l.event])).toEqual([['info', 'attempt'], ['error', 'failed']]);
    });
    it('a message stuck in Sending can be found and taken over exactly once', async () => {
      await s.insertMessage(msg(1)); await s.claim(id(1), ['Queued']); expect(await s.staleSending('2000-01-01T00:00:00.000Z')).toEqual([]);
      const later = '2999-01-01T00:00:00.000Z'; expect((await s.staleSending(later)).map((m) => m.id)).toEqual([id(1)]); expect((await s.claimStale(id(1), later))).toMatchObject({ id: id(1) });
      await s.updateMessage(id(1), { status: 'Sent' }); expect(await s.claimStale(id(1), later)).toBeNull(); expect(await s.staleSending(later)).toEqual([]);
    });
    it('templates: save (insert and update), get, list, delete', async () => {
      const t = { id: id(70), name: 'Welcome', category: 'Welcome', subject: 'Hi {{customer_name}}', bodyHtml: '<p>x</p>', isEnabled: true, createdBy: U }; await s.saveTemplate(t);
      await s.saveTemplate({ ...t, name: 'Welcome v2', isEnabled: false }); await s.saveTemplate({ ...t, id: id(71), name: 'A first' });
      expect((await s.listTemplates()).map((x) => x.name)).toEqual(['A first', 'Welcome v2']); expect(await s.getTemplate(id(70))).toMatchObject({ isEnabled: false, subject: 'Hi {{customer_name}}' }); expect(await s.deleteTemplate(id(70))).toBe(true); expect(await s.deleteTemplate(id(70))).toBe(false);
    });
    it('inbox: stored once per provider message, newest first, paged', async () => {
      const r = (n, at) => ({ providerId: `g${n}`, subject: `S${n}`, fromEmail: 'a@b.com', receivedAt: at, isRead: false, attachments: [{ file_name: 'a.pdf' }] });
      expect(await s.upsertInbox(A1, [r(1, '2026-12-01T00:00:00.000Z'), r(2, '2026-12-03T00:00:00.000Z')])).toEqual({ inserted: 2 }); expect(await s.upsertInbox(A1, [r(2, '2026-12-03T00:00:00.000Z'), r(3, '2026-12-02T00:00:00.000Z')])).toEqual({ inserted: 1 });
      const l = await s.listInbox(A1, {}); expect(l.messages.map((m) => m.subject)).toEqual(['S2', 'S3', 'S1']); expect(l.messages[0].attachments).toEqual([{ file_name: 'a.pdf' }]); expect((await s.listInbox(A1, { limit: 1 })).messages).toHaveLength(1);
    });
  });
}
module.exports = { emailStoreContract };
