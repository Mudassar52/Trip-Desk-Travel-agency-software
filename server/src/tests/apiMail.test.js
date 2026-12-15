const { createProviders } = require('../email/providers');

const msg = (extra = {}) => ({ from: { name: 'Al Noor Travel', email: 'info@alnoor.com' }, to: ['a@x.com'], cc: [], bcc: ['boss@alnoor.com'], subject: 'Hello', html: '<b>Hi</b>', text: 'Hi', messageId: 'm-1', attachments: [{ name: 'v.pdf', mime: 'application/pdf', buffer: Buffer.from('PDF') }], ...extra });
const reply = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body) });
const fake = (res) => { const calls = []; const fetch = async (url, o) => { calls.push({ url, o, body: JSON.parse(o.body) }); if (res instanceof Error) throw res; return res; }; return { calls, p: createProviders({ fetch }) }; };

describe('sending through Resend and Brevo (HTTPS)', () => {
  it('Resend: request shape and message id', async () => {
    const { calls, p } = fake(reply(200, { id: 'r-1' }));
    expect(await p.send({ provider: 'resend' }, 'key_123456789', msg())).toEqual({ providerMessageId: 'r-1' });
    const c = calls[0];
    expect(c.url).toBe('https://api.resend.com/emails');
    expect(c.o.headers.Authorization).toBe('Bearer key_123456789');
    expect(c.body).toMatchObject({ from: 'Al Noor Travel <info@alnoor.com>', to: ['a@x.com'], bcc: ['boss@alnoor.com'], subject: 'Hello' });
    expect(c.body.cc).toBeUndefined();
    expect(c.body.attachments).toEqual([{ filename: 'v.pdf', content: Buffer.from('PDF').toString('base64') }]);
  });
  it('Brevo: request shape and message id', async () => {
    const { calls, p } = fake(reply(201, { messageId: '<b-1@x>' }));
    expect(await p.send({ provider: 'brevo' }, 'xkeysib-123456', msg())).toEqual({ providerMessageId: '<b-1@x>' });
    expect(calls[0].o.headers['api-key']).toBe('xkeysib-123456');
    expect(calls[0].body).toMatchObject({ sender: { name: 'Al Noor Travel', email: 'info@alnoor.com' }, to: [{ email: 'a@x.com' }], htmlContent: '<b>Hi</b>' });
    expect(calls[0].body.attachment[0].name).toBe('v.pdf');
  });
  it('explains an unverified domain, a bad key and an outage', async () => {
    await expect(fake(reply(403, { message: 'The alnoor.com domain is not verified' })).p.send({ provider: 'resend' }, 'k'.repeat(12), msg())).rejects.toThrow(/domain is verified/);
    await expect(fake(reply(401, { message: 'bad' })).p.send({ provider: 'brevo' }, 'k'.repeat(12), msg())).rejects.toThrow(/API key/);
    await expect(fake(reply(503, {})).p.send({ provider: 'resend' }, 'k'.repeat(12), msg())).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
  it('a lost connection mid-send is reported as uncertain, never as failed-for-sure', async () => {
    await expect(fake(new Error('ECONNRESET')).p.send({ provider: 'resend' }, 'k'.repeat(12), msg())).rejects.toMatchObject({ code: 'SENDING_INTERRUPTED' });
  });
});
