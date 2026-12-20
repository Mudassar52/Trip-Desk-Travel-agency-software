/** Decides what a file REALLY is from its first bytes. The name and the type the browser claims are never trusted. */
const TYPES = {
  webm:{mime:'audio/webm',exts:['webm']},
  pdf: { mime: 'application/pdf', exts: ['pdf'] },
  jpg: { mime: 'image/jpeg', exts: ['jpg', 'jpeg'] },
  png: { mime: 'image/png', exts: ['png'] },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', exts: ['docx'] },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', exts: ['xlsx'] }
};
function sniff(buf) {
  if(buf.length>50 && buf.readUInt32BE(0)===0x1a45dfa3 && buf.subarray(0,128).includes('webm') && buf.subarray(0,4096).includes('A_OPUS') && buf.subarray(0,4096).includes('OpusHead')) return 'webm';
  if (buf.length >= 5 && buf.slice(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {          // an Office file is a zip; tell Word from Excel by its inner folder name
    const head = buf.slice(0, Math.min(buf.length, 4096)).toString('latin1'); const tail = buf.slice(Math.max(0, buf.length - 65536)).toString('latin1');
    const text = head + tail; if (text.includes('word/')) return 'docx'; if (text.includes('xl/')) return 'xlsx';
  }
  return null;
}
/** -> { ok, kind, mime } where the claimed extension must agree with the real content. */
function check(name, buf) {
  const kind = sniff(buf); if (!kind) return { ok: false, reason: 'This file type is not allowed. Use PDF, JPG, PNG, DOCX or XLSX.' };
  const ext = String(name).split('.').pop().toLowerCase();
  if (!TYPES[kind].exts.includes(ext)) return { ok: false, reason: 'The file name does not match what the file really is.' };
  return { ok: true, kind, mime: TYPES[kind].mime };
}
module.exports = { sniff, check, TYPES };
