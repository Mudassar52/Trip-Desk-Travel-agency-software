const { ROLE_PRESETS } = require('../security/roles');
const { hashPassword, passwordPolicyError } = require('../security/password');

/** Creates every preset role that does not exist yet (safe to run again). Returns the ids of the roles it created. */
async function seedRoles(store) {
  const created = {};
  for (const [name, r] of Object.entries(ROLE_PRESETS)) {
    if (await store.findRoleByName(name)) continue;
    created[name] = await store.createRole({ name, description: r.description, isOwner: !!r.isOwner, permissions: r.permissions, capabilities: r.capabilities });
  }
  return created;
}

/**
 * First-run setup. There is NO default account: the Owner is created once, with a password the person chooses.
 * Safe to run again after a partial failure: existing roles are reused, and the Owner is created only if nobody holds the Owner role yet.
 */
async function createOwner(store, { username, fullName, password, hashParams = {} }) {
  const data = { username, fullName, password, hashParams };
  return store.provisionOwner ? store.provisionOwner(tx => writeOwner(tx, data)) : writeOwner(store, data);
}

async function writeOwner(store, { username, fullName, password, hashParams }) {
  const bad = passwordPolicyError(password, username);
  if (bad) throw new Error(bad);
  if (!/^[a-z0-9._-]{3,40}$/i.test(String(username || ''))) throw new Error('Username must be 3-40 characters: letters, digits, dot, dash, underscore.');
  if (!String(fullName || '').trim()) throw new Error('Full name is required.');
  await seedRoles(store);
  const owner = await store.findRoleByName('Owner');
  if (!owner?.isOwner) throw new Error('Owner role is not configured correctly.');
  if ((await store.countUsersWithRole(owner.id)) > 0) throw new Error('An Owner account already exists. Use the application to manage users.');
  return store.createUser({ username, fullName: String(fullName).trim(), passwordHash: hashPassword(password, hashParams), roleId: owner.id, mustChangePassword: false });
}
module.exports = { seedRoles, createOwner };
