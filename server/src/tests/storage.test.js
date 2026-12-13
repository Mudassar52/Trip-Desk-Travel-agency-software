const fs = require('fs'); const os = require('os'); const path = require('path');
const { createFileStorage } = require('../documents/fileStorage'); const { createS3Storage } = require('../documents/s3Storage'); const { sniff, check } = require('../documents/fileSniff');

describe('file storage', () => {
  it('stores, reads and deletes by key; refuses to overwrite; deleting twice is fine', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-')); const s = createFileStorage(root); const key = 'ab/cd/abcdef12-0000';
    await s.put(key, Buffer.from('hello')); expect((await s.get(key)).toString()).toBe('hello'); await expect(s.put(key, Buffer.from('x'))).rejects.toThrow(); await s.delete(key); await s.delete(key); await expect(s.get(key)).rejects.toThrow();
  });
  it('a key can never escape the storage folder', async () => {
    const s = createFileStorage(fs.mkdtempSync(path.join(os.tmpdir(), 'st-')));
    for (const k of ['../etc/passwd', '/etc/passwd', 'ab/../../x1234567', 'a b c d e f g h', '..\\x', '']) await expect(s.get(k)).rejects.toThrow(/bad storage key/);
  });
  it('S3 adapter sends the right requests (fake client) and reads the body back', async () => {
    const calls = []; const objects = new Map();
    class Cmd { constructor(i) { this.input = i; } } const commands = { PutObjectCommand: class extends Cmd {}, GetObjectCommand: class extends Cmd {}, DeleteObjectCommand: class extends Cmd {} };
    const client = { async send(c) { calls.push([c.constructor.name, c.input.Key]); if (c instanceof commands.PutObjectCommand) objects.set(c.input.Key, c.input.Body); if (c instanceof commands.DeleteObjectCommand) objects.delete(c.input.Key); if (c instanceof commands.GetObjectCommand) { const b = objects.get(c.input.Key); return { Body: (async function* () { yield b.slice(0, 2); yield b.slice(2); })() }; } return {}; } };
    const s = createS3Storage({ client, commands, bucket: 'b' }); await s.put('k1', Buffer.from('abcdef'), 'application/pdf'); expect((await s.get('k1')).toString()).toBe('abcdef'); await s.delete('k1');
    expect(calls).toEqual([['PutObjectCommand', 'k1'], ['GetObjectCommand', 'k1'], ['DeleteObjectCommand', 'k1']]); expect(() => createS3Storage({})).toThrow();
  });
});
describe('file type detection', () => {
  const pdf = Buffer.from('%PDF-1.7\n...'); const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]); const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
  const zip = (inner) => Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.from(`....${inner}....`)]);
  it('recognises allowed types by content', () => { expect([sniff(pdf), sniff(png), sniff(jpg), sniff(zip('word/document.xml')), sniff(zip('xl/workbook.xml'))]).toEqual(['pdf', 'png', 'jpg', 'docx', 'xlsx']); });
  it('rejects programs, scripts, archives and empty files, whatever they are called', () => {
    for (const b of [Buffer.from('MZ\x90\x00'), Buffer.from('#!/bin/sh\nrm -rf /'), Buffer.from('<html><script>alert(1)</script>'), zip('something/else'), Buffer.alloc(0)]) expect(sniff(b)).toBeNull();
    expect(check('invoice.pdf', Buffer.from('MZ\x90\x00')).ok).toBe(false);
  });
  it('the name must agree with the real content', () => { expect(check('Passport.PDF', pdf)).toMatchObject({ ok: true, mime: 'application/pdf' }); expect(check('photo.jpeg', jpg).ok).toBe(true); expect(check('evil.pdf', png).ok).toBe(false); expect(check('noext', pdf).ok).toBe(false); });
});
