const crypto = require('crypto');
const { createOwner, seedRoles } = require('./bootstrap');

class SetupError extends Error { constructor(message, status = 400, code = 'SETUP_REFUSED') { super(message); this.status = status; this.code = code; } }

/**
 * First-run registration of the Owner, from the desktop app (replaces the command-line "create-owner" step).
 *  - Works exactly ONCE: as soon as anybody holds the Owner role it answers "already registered" and creates nothing.
 *  - Needs the SETUP_KEY that whoever runs the server set in the environment (compared in constant time), so a stranger who finds the
 *    server address cannot take the Owner account. In production a server with no SETUP_KEY refuses to register anybody.
 *  - One registration at a time (a second request waits, then sees the Owner already exists).
 */
function createOwnerSetup({ store, config }) {
  let chain = Promise.resolve();
  const same = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(); const y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };

  async function ownerExists() {
    const role = await store.findRoleByName('Owner');
    return !!role && (await store.countUsersWithRole(role.id)) > 0;
  }
  async function status() {
    const exists = await ownerExists();
    return { ownerExists: exists, setupKeyRequired: !exists && !!(config.setupKey || config.production) };
  }
  function register(input) {
    const run = chain.then(async () => {
      if (await ownerExists()) throw new SetupError('The Owner account is already registered. Sign in instead.', 409, 'OWNER_EXISTS');
      if (config.setupKey) { if (!same(input.setupKey || '', config.setupKey)) throw new SetupError('The setup code is not correct.', 403, 'BAD_SETUP_KEY'); }
      else if (config.production) throw new SetupError('This server has no SETUP_KEY. Ask whoever runs the server to set SETUP_KEY and restart it.', 403, 'SETUP_KEY_MISSING');
      try { await seedRoles(store); return await createOwner(store, { username: input.username, fullName: input.fullName, password: input.password, hashParams: config.hashParams || {} }); }
      catch (e) { if (e instanceof SetupError) throw e; const err = new SetupError(e.message || 'Could not create the Owner account.', 400, 'VALIDATION'); throw err; }
    });
    chain = run.catch(() => {});
    return run;
  }
  return { status, register, ownerExists };
}
module.exports = { createOwnerSetup, SetupError };
