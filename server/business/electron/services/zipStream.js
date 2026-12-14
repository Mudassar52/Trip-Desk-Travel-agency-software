/**
 * Streaming zip reading/writing for backups. Memory use is bounded by a few buffers, NOT by the size of the archive: the previous
 * implementation built the whole archive in RAM (about 5x the size of the documents - a 1 GB document store was killed by the
 * operating system for running out of memory, and restore read the whole archive into memory the same way).
 *
 * Standard zip format both ways, so backups made by earlier versions restore, and new backups open in any zip tool.
 * yauzl does not verify checksums itself, so every entry read here is CRC-32 checked: a damaged archive fails loudly.
 */
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const yazl = require('yazl');
const yauzl = require('yauzl');

// Already-compressed formats are stored as they are: deflating them costs a lot of CPU and saves nothing.
const STORE_ONLY = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.heic', '.pdf', '.zip', '.mp4', '.mov', '.docx', '.xlsx', '.pptx']);

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();

class Crc32 extends Transform {
  constructor() { super(); this.crc = 0xffffffff; this.bytes = 0; }
  _transform(chunk, _enc, cb) {
    let c = this.crc;
    for (let i = 0; i < chunk.length; i++) c = CRC_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
    this.crc = c; this.bytes += chunk.length;
    cb(null, chunk);
  }
  get value() { return (this.crc ^ 0xffffffff) >>> 0; }
}

/** Every regular file below dir as { abs, name } where name uses "/" separators (the zip convention). */
function* walk(dir, base = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) yield* walk(path.join(dir, e.name), rel);
    else if (e.isFile()) yield { abs: path.join(dir, e.name), name: rel };
  }
}

/** Writes target atomically (to target.partial, then renamed): a crash mid-write never leaves a half archive under the real name. */
async function writeArchive(target, { files = [], buffers = [] }) {
  const zip = new yazl.ZipFile();
  for (const f of files) zip.addFile(f.abs, f.name, { compress: !STORE_ONLY.has(path.extname(f.name).toLowerCase()) });
  for (const b of buffers) zip.addBuffer(b.data, b.name);
  zip.end();
  const partial = `${target}.partial`;
  try {
    await pipeline(zip.outputStream, fs.createWriteStream(partial));
    fs.renameSync(partial, target);
  } catch (err) {
    try { fs.unlinkSync(partial); } catch (_) { /* never created */ }
    throw err;
  }
}

const openZip = (file) => new Promise((resolve, reject) => {
  yauzl.open(file, { lazyEntries: true, autoClose: false }, (err, zip) => (err ? reject(err) : resolve(zip)));
});

/**
 * Reads every entry of the archive, CRC-checking each one. mapDest(name) returns a file path to extract that entry to, or null to
 * read-and-check it without keeping it. Returns { entries, extracted }. Rejects on a malformed archive or any checksum mismatch.
 */
async function scan(file, mapDest = () => null) {
  const zip = await openZip(file);
  const entries = []; let extracted = 0;
  try {
    await new Promise((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        const isDir = /\/$/.test(entry.fileName);
        entries.push({ name: entry.fileName, isDirectory: isDir, size: entry.uncompressedSize });
        if (isDir) return zip.readEntry();
        const dest = mapDest(entry.fileName);
        zip.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          const crc = new Crc32();
          let sink;
          if (dest) { fs.mkdirSync(path.dirname(dest), { recursive: true }); sink = fs.createWriteStream(dest); } else { sink = new (require('stream').Writable)({ write(_c, _e, cb) { cb(); } }); }
          pipeline(stream, crc, sink).then(() => {
            if (crc.value !== (entry.crc32 >>> 0)) throw new Error(`checksum mismatch in "${entry.fileName}"`);
            if (dest) extracted++;
            zip.readEntry();
          }).catch(reject);
        });
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return { entries, extracted };
}

module.exports = { walk, writeArchive, scan };
