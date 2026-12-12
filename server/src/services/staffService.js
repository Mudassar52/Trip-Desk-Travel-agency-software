const { MODULES } = require('../security/modules');
const { hashPassword, passwordPolicyError } = require('../security/password');
const { AuthError } = require('./authService');

/**
 * Staff and role management for the Owner / administrators.
 * The rule that matters most is NO PRIVILEGE ESCALATION: a person can only hand out a role (or build one) whose every right they hold themselves.
 * Otherwise anyone allowed to "manage staff" could make themselves, or a friend, more powerful than they are. The Owner role is unique, cannot be
 * assigned, edited or removed, and Owner is the only one who bypasses the comparison (they hold every right by definition).
 */
const ACTIONS = ['view', 'create', 'edit', 'delete'];
const CAPABILITIES = ['view_profit', 'view_supplier_costs', 'export_reports', 'approve_requests', 'view_staff_monitoring', 'manage_chat', 'manage_attendance'];
const USERNAME = /^[a-z0-9._-]{3,40}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BCRYPT = /^\$2[aby]\$(1[0-4]|0[4-9])\$[./A-Za-z0-9]{53}$/;          // the desktop's own verifier format (cost 4-14)
const bad = (m, status = 400) => new AuthError('VALIDATION', m, status);

function cleanPermissions(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('permissions must be an object.');
  const out = {};
  for (const [m, p] of Object.entries(input)) {
    if (!MODULES.includes(m)) throw bad(`Unknown module: ${m}.`);
    if (!p || typeof p !== 'object') throw bad(`Permissions for ${m} must be an object.`);
    out[m] = {};
    for (const a of ACTIONS) { const v = p[a]; if (v !== undefined && ![true, false, 0, 1].includes(v)) throw bad(`${m}.${a} must be true or false.`); out[m][a] = v ? 1 : 0; }
    for (const k of Object.keys(p)) if (!ACTIONS.includes(k)) throw bad(`Unknown right "${k}" for ${m}.`);
  }
  for (const m of MODULES) if (!out[m]) out[m] = { view: 0, create: 0, edit: 0, delete: 0 };    // a module that is not mentioned is NOT granted
  return out;
}
function cleanCapabilities(input) {
  if (!Array.isArray(input)) throw bad('capabilities must be a list.');
  for (const c of input) if (!CAPABILITIES.includes(c)) throw bad(`Unknown capability: ${c}.`);
  return [...new Set(input)];
}

function createStaffService({ store, auth, now = () => Date.now(), hashParams = {} }) {
  const audit = (action, o = {}) => store.appendAudit({ at: new Date(now()).toISOString(), actor_id: o.actor || null, action, entity: o.entity || null, entity_id: o.entityId || null, detail: o.detail || null });
  const forbid = (m) => new AuthError('FORBIDDEN', m, 403);

  /** Every right in (permissions, capabilities) must also be held by the actor (Owner holds everything). */
  function ensureWithin(actor, permissions, capabilities) {
    if (actor.isOwner) return;
    for (const [m, p] of Object.entries(permissions || {})) for (const a of ACTIONS) if (p[a] && !auth.can(actor, m, a)) throw forbid(`You cannot grant "${a}" on ${m}, because you do not have that right yourself.`);
    for (const c of capabilities || []) if (!auth.hasCapability(actor, c)) throw forbid(`You cannot grant "${c}", because you do not have it yourself.`);
  }
  const publicUser = (u) => ({ id: u.id, username: u.username, fullName: u.fullName, email: u.email, phone: u.phone, roleId: u.roleId, roleName: u.roleName, isOwner: !!u.isOwner, isActive: u.isActive, mustChangePassword: u.mustChangePassword, lockedUntil: u.lockedUntil,
    registeredVia: u.registeredVia || 'server', lastLoginAt: u.lastLoginAt || null, activeSessions: u.activeSessions || 0, deviceCount: u.deviceCount || 0 });

  async function listUsers(actor) { auth.require(actor, 'staff', 'view'); return (await store.listUsers()).map(publicUser); }
  async function listRoles(actor) { auth.require(actor, 'staff', 'view'); return store.listRoles(); }

  /**
   * Creates the ONE canonical staff identity. Two ways in:
   *  - from the Office Staff screen while the server is reachable: a temporary password (the person must change it at first sign-in);
   *  - a desktop that created the person while it was OFFLINE registers them now: it proposes the UUID it already gave them
   *    (`id`) and sends the password VERIFIER it holds (a bcrypt hash - never the password itself). The server stores that hash as a legacy hash,
   *    so the person signs in with the same password, and it is upgraded to scrypt at their first server sign-in.
   * Retrying is safe: the UUID is the idempotency key. The same UUID with the same user name returns the existing account (`existing: true`);
   * the same UUID with another user name, or a user name already held by another UUID, is refused (409) and nothing is created.
   */
  async function createUser(actor, { id = null, username, fullName, email, phone, roleId, temporaryPassword, passwordHash = null, mustChangePassword = true, registeredVia = 'server', registeredDeviceId = null }) {
    auth.require(actor, 'staff', 'create');
    if (!USERNAME.test(String(username || ''))) throw bad('User name must be 3-40 characters: letters, digits, dot, dash, underscore.');
    if (!String(fullName || '').trim() || String(fullName).length > 120) throw bad('Full name is required.');
    if (id !== null && !UUID.test(String(id))) throw bad('id is not valid.');
    if (!['server', 'desktop_offline', 'desktop_local'].includes(registeredVia)) throw bad('registeredVia is not valid.');
    if (registeredDeviceId !== null && !UUID.test(String(registeredDeviceId))) throw bad('registeredDeviceId is not valid.');
    if (passwordHash !== null) {
      if (temporaryPassword) throw bad('Send either a temporary password or a password hash, not both.');
      if (registeredVia === 'server') throw bad('A password hash is only accepted when a desktop registers someone it created.');
      if (!BCRYPT.test(String(passwordHash))) throw bad('passwordHash must be a bcrypt hash.');
    } else {
      const weak = passwordPolicyError(temporaryPassword, username); if (weak) throw bad(weak);
    }
    const role = await store.getRole(roleId);
    if (!role) throw bad('Choose a role.');
    if (role.isOwner) throw forbid('The Owner role cannot be given to anyone else.');
    ensureWithin(actor, role.permissions, role.capabilities);
    const lower = String(username).toLowerCase();
    if (id) {                                                           // a retried registration: the first attempt may have succeeded
      const already = await store.getUserById(id);
      if (already) {
        if (already.username === lower) return { id, existing: true };
        throw new AuthError('ID_CONFLICT', 'That staff id is already used by another account.', 409);
      }
    }
    let newId;
    try {
      newId = await store.createUser({ id: id || undefined, username, fullName: String(fullName).trim(), email: email || null, phone: phone || null, roleId,
        passwordHash: passwordHash || hashPassword(temporaryPassword, hashParams), mustChangePassword: passwordHash ? !!mustChangePassword : true, registeredVia, registeredDeviceId });
    } catch (e) {
      if (/user id already exists/i.test(e.message)) {                   // two registrations of the same person raced: the other one won
        const won = await store.getUserById(id);
        if (won && won.username === lower) return { id, existing: true };
        throw new AuthError('ID_CONFLICT', 'That staff id is already used by another account.', 409);
      }
      if (/already exists/i.test(e.message)) throw bad('That user name is already taken.', 409);
      throw e;
    }
    await audit('user.created', { actor: actor.userId, entity: 'user', entityId: newId, detail: { username: lower, role: role.name, via: registeredVia, ...(registeredDeviceId ? { device: registeredDeviceId } : {}) } });
    return { id: newId, existing: false };
  }

  /** Name, e-mail and phone. The user name never changes (it is how the person signs in everywhere). */
  async function updateProfile(actor, userId, { fullName, email, phone }) {
    auth.require(actor, 'staff', 'edit');
    const target = await store.getUserById(userId); if (!target) throw new AuthError('NOT_FOUND', 'User not found.', 404);
    const access = await store.getAccess(userId);
    if (access && access.isOwner && !actor.isOwner) throw forbid('Only the Owner can change the Owner account.');
    const patch = {};
    if (fullName !== undefined) { const n = String(fullName || '').trim(); if (!n || n.length > 120) throw bad('Full name is required.'); patch.fullName = n; }
    if (email !== undefined) { const e = email ? String(email).trim() : null; if (e && (e.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))) throw bad('E-mail address is not valid.'); patch.email = e; }
    if (phone !== undefined) { const p = phone ? String(phone).trim().slice(0, 40) : null; patch.phone = p; }
    if (!Object.keys(patch).length) return;
    await store.updateUser(userId, patch);
    await audit('user.profile_changed', { actor: actor.userId, entity: 'user', entityId: userId, detail: { fields: Object.keys(patch) } });
  }

  async function changeRole(actor, userId, roleId) {
    auth.require(actor, 'staff', 'edit');
    if (userId === actor.userId) throw forbid('You cannot change your own role.');
    const target = await store.getUserById(userId); if (!target) throw new AuthError('NOT_FOUND', 'User not found.', 404);
    const current = await store.getRole(target.roleId);
    if (current && current.isOwner) throw forbid('The Owner role cannot be changed.');
    const role = await store.getRole(roleId); if (!role) throw bad('Choose a role.');
    if (role.isOwner) throw forbid('The Owner role cannot be given to anyone else.');
    ensureWithin(actor, role.permissions, role.capabilities);
    await store.updateUser(userId, { roleId });                       // rights are read on every request, so this applies to the person's next action
    await audit('user.role_changed', { actor: actor.userId, entity: 'user', entityId: userId, detail: { from: current && current.name, to: role.name } });
  }

  async function createRole(actor, { name, description = '', permissions, capabilities = [] }) {
    auth.require(actor, 'staff', 'create');
    const n = String(name || '').trim();
    if (n.length < 2 || n.length > 60) throw bad('Role name must be 2-60 characters.');
    if (n.toLowerCase() === 'owner') throw forbid('"Owner" is reserved.');
    const perms = cleanPermissions(permissions); const caps = cleanCapabilities(capabilities);
    ensureWithin(actor, perms, caps);
    let id;
    try { id = await store.createRole({ name: n, description: String(description).slice(0, 300), isOwner: false, permissions: perms, capabilities: caps }); }
    catch (e) { if (/already exists/i.test(e.message)) throw bad('A role with that name already exists.', 409); throw e; }
    await audit('role.created', { actor: actor.userId, entity: 'role', entityId: id, detail: { name: n } });
    return { id };
  }

  async function updateRole(actor, roleId, { permissions, capabilities }) {
    auth.require(actor, 'staff', 'edit');
    const role = await store.getRole(roleId); if (!role) throw new AuthError('NOT_FOUND', 'Role not found.', 404);
    if (role.isOwner) throw forbid('The Owner role cannot be changed.');
    const perms = cleanPermissions(permissions); const caps = capabilities === undefined ? role.capabilities : cleanCapabilities(capabilities);
    ensureWithin(actor, perms, caps);
    const version = await store.replaceRoleAccess(roleId, perms, caps);   // one transaction; the version goes up so offline snapshots know they are stale
    const changed = [];
    for (const m of MODULES) for (const a of ACTIONS) if (!!(role.permissions[m] && role.permissions[m][a]) !== !!perms[m][a]) changed.push(`${m}.${a}:${perms[m][a] ? 'on' : 'off'}`);
    await audit('role.permissions_changed', { actor: actor.userId, entity: 'role', entityId: roleId, detail: { role: role.name, version, changed: changed.slice(0, 200), capabilities: caps } });
    return { permissionVersion: version };
  }

  return { listUsers, listRoles, createUser, updateProfile, changeRole, createRole, updateRole, CAPABILITIES };
}
module.exports = { createStaffService, cleanPermissions, cleanCapabilities };
