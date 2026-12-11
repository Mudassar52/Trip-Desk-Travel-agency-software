const fs = require('fs'); const path = require('path');
/** Folder-based object storage for development and tests. Keys are made by the server (hex/slash only), and a key can never leave the root folder.
 *  Production uses s3Storage.js (durable). Do NOT use this on Render: its disk is wiped on every deploy and restart. */
function createFileStorage(root) {
  const resolve = (key) => { if (!/^[0-9a-f/-]{8,200}$/.test(key) || key.includes('..')) throw new Error('bad storage key'); const p = path.resolve(root, key); if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error('bad storage key'); return p; };
  return {
    kind: 'file',
    async put(key, buf) { const p = resolve(key); await fs.promises.mkdir(path.dirname(p), { recursive: true }); await fs.promises.writeFile(p, buf, { flag: 'wx' }); },
    async get(key) { return fs.promises.readFile(resolve(key)); },
    async delete(key) { try { await fs.promises.unlink(resolve(key)); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  };
}
module.exports = { createFileStorage };
