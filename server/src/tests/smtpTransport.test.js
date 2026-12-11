const { createSmtp, isPrivateIp } = require('../email/smtpTransport');

const make = (addr, opts = {}) => {
  const made = [];
  const nodemailer = { createTransport: (o) => { made.push(o); return { sendMail: async () => ({}), verify: async () => { if (opts.err) throw opts.err; } }; } };
  return { made, smtp: createSmtp({ nodemailer, lookup: async () => (addr ? [{ address: addr }] : []) }) };
};
const account = { host: 'mail.privateemail.com', port: 465, secure: true, username: 'a@x.com', password: 'p' };

describe('server SMTP', () => {
  it('recognises private and public addresses', () => {
    for (const ip of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '172.20.1.1', '192.168.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) expect(isPrivateIp(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '198.51.100.7', '2606:4700::1']) expect(isPrivateIp(ip), ip).toBe(false);
  });
  it('dials the checked address, keeps the real name for TLS, and never sends the password in clear', async () => {
    const { made, smtp } = make('198.51.100.7');
    await smtp.send(account, 'raw', {}); await smtp.send({ ...account, port: 587, secure: false }, 'raw', {});
    expect(made[0]).toMatchObject({ host: '198.51.100.7', secure: true, tls: { servername: 'mail.privateemail.com' }, connectionTimeout: 15000 });
    expect(made[1]).toMatchObject({ secure: false, requireTLS: true });
  });
  it('refuses internal hosts, odd ports and unresolvable names', async () => {
    await expect(make('10.1.2.3').smtp.send(account, 'r', {})).rejects.toThrow(/not allowed/);
    await expect(make('198.51.100.7').smtp.send({ ...account, host: 'localhost' }, 'r', {})).rejects.toThrow(/not allowed/);
    await expect(make('198.51.100.7').smtp.send({ ...account, port: 6379 }, 'r', {})).rejects.toThrow(/mail port/);
    await expect(make(null).smtp.send(account, 'r', {})).rejects.toThrow(/not allowed/);
  });
  it('explains failed connection tests in plain words', async () => {
    const t = (err) => make('198.51.100.7', { err }).smtp.verify(account);
    await expect(t(Object.assign(new Error('Invalid login: 535'), { code: 'EAUTH' }))).rejects.toThrow(/user name or password/);
    await expect(t(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))).rejects.toThrow(/Render Free blocks/);
    await expect(t(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).rejects.toThrow(/was not found/);
    await expect(make('198.51.100.7').smtp.verify(account)).resolves.toBeUndefined();
  });
});
