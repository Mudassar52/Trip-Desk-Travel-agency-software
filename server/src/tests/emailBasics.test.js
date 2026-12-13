const crypto = require('crypto'); const { createSecretBox } = require('../email/secretBox'); const { build, addr } = require('../email/mime'); const { parseMessage } = require('../email/gmailParse');
const key = crypto.randomBytes(32).toString('base64');
describe('secret box', () => {
  it('round-trips, never repeats, and refuses a wrong key or a changed byte', () => {
    const a = createSecretBox(key); const t = '1//0gRefreshTokenValue'; const e1 = a.encrypt(t); const e2 = a.encrypt(t); expect(e1).not.toBe(e2); expect(e1).not.toContain(t); expect(a.decrypt(e1)).toBe(t);
    expect(() => createSecretBox(crypto.randomBytes(32).toString('base64')).decrypt(e1)).toThrow(); const parts = e1.split('.'); parts[3] = Buffer.from('tampered-bytes').toString('base64url'); expect(() => a.decrypt(parts.join('.'))).toThrow(); expect(() => a.decrypt('garbage')).toThrow();
  });
  it('needs a real 32-byte key', () => { for (const k of ['', 'short', undefined, Buffer.alloc(16).toString('base64')]) expect(() => createSecretBox(k)).toThrow(/32 random bytes/); });
});
describe('email builder', () => {
  const base = { from: { name: 'Al Noor Travel', email: 'office@agency.com' }, to: ['ali@example.com'], subject: 'Booking BK-1025', html: '<p>Hello</p>', text: 'Hello' };
  it('builds a readable multipart message with the right headers', () => {
    const s = build(base).toString(); expect(s).toMatch(/^From: "Al Noor Travel" <office@agency.com>\r\nTo: ali@example.com\r\n/); expect(s).toContain('Subject: Booking BK-1025'); expect(s).toContain('multipart/alternative'); expect(s).toContain('MIME-Version: 1.0');
    expect(Buffer.from(s.split('Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0].replace(/\r\n/g, ''), 'base64').toString()).toBe('<p>Hello</p>');
  });
  it('Urdu / emoji subjects and names are encoded; attachments are included', () => {
    const s = build({ ...base, from: { name: 'الف ٹریول', email: 'office@agency.com' }, subject: 'عمرہ پیکج ✈️ تصدیق', attachments: [{ name: 'Invoice 12.pdf', mime: 'application/pdf', buffer: Buffer.from('%PDF-1.7 x') }] }).toString();
    expect(s).toMatch(/Subject: =\?UTF-8\?B\?/); expect(s).not.toMatch(/[^\x00-\x7f]/); expect(s).toContain('multipart/mixed'); expect(s).toContain('filename="Invoice 12.pdf"'); expect(s).toContain('Content-Type: application/pdf; name="Invoice 12.pdf"');
  });
  it('header injection is refused everywhere', () => {
    for (const bad of [{ subject: 'Hi\r\nBcc: spy@evil.com' }, { subject: 'Hi\nX: y' }, { to: ['a@b.com\r\nBcc: spy@evil.com'] }, { cc: ['x@y.com>\r\nBcc: z@y.com'] }, { from: { name: 'Evil\r\nBcc: a@b.com', email: 'o@a.com' } }, { from: { name: '', email: 'o@a.com\nBcc: x@y.com' } }]) expect(() => build({ ...base, ...bad })).toThrow();
    expect(() => build({ ...base, attachments: [{ name: 'a\r\nBcc: x@y.com.pdf', mime: 'application/pdf', buffer: Buffer.from('x') }] })).toThrow();
  });
  it('address validation', () => { for (const a of ['ali@example.com', 'a.b+c@sub.example.co.uk']) expect(addr(a)).toBe(a); for (const a of ['', 'no-at', 'a@b', 'a b@c.com', '<a@b.com>', 'a@b.com, c@d.com', 'a@b.c']) expect(() => addr(a)).toThrow(); expect(() => build({ ...base, to: [] })).toThrow(/recipient/); });
  it('Bcc goes in the header only when asked (Gmail raw needs it, Graph does not)', () => { expect(build({ ...base, bcc: ['boss@agency.com'] }).toString()).toContain('Bcc: boss@agency.com'); expect(build({ ...base, bcc: ['boss@agency.com'], includeBcc: false }).toString()).not.toContain('boss@agency.com'); });
  it('plain-text-only and html-only messages work', () => { expect(build({ ...base, html: undefined }).toString()).toContain('text/plain'); expect(build({ ...base, text: undefined }).toString()).toContain('text/html'); });
});
describe('Gmail message parsing', () => {
  it('decodes sender, subject, plain text, attachments and read state', () => {
    const b64 = (s) => Buffer.from(s).toString('base64url');
    const m = parseMessage({ id: 'g1', threadId: 't1', snippet: 'Hi', internalDate: '1764806400000', labelIds: ['INBOX', 'UNREAD'], payload: { headers: [{ name: 'From', value: '=?UTF-8?B?QWxpIFJhemE=?= <Ali@Example.com>' }, { name: 'Subject', value: 'Umrah date' }, { name: 'To', value: 'office@agency.com' }], mimeType: 'multipart/mixed', parts: [{ mimeType: 'text/plain', body: { data: b64('Please change my date') } }, { mimeType: 'application/pdf', filename: 'p.pdf', body: { attachmentId: 'a1', size: 10 } }] } });
    expect(m).toMatchObject({ providerId: 'g1', fromName: 'Ali Raza', fromEmail: 'ali@example.com', subject: 'Umrah date', bodyText: 'Please change my date', isRead: false, attachments: [{ file_name: 'p.pdf', mime_type: 'application/pdf', size_bytes: 10 }] }); expect(m.receivedAt).toBe('2025-12-04T00:00:00.000Z');
  });
});
