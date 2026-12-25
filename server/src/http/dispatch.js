const { createHash, timingSafeEqual } = require('node:crypto');
const { createOwner } = require('../services/bootstrap');
const { passwordPolicyError } = require('../security/password');
const digest = text => createHash('sha256').update(text).digest();
const { AuthError } = require('../services/authService');
const { ActivityError } = require('../activity/activityService');
const { AttendanceError } = require('../attendance/attendanceService');
const { ChatError } = require('../chat/chatService');
const { DocumentError } = require('../documents/documentService');
const { EmailError } = require('../email/emailService');
const { createRateLimiter } = require('../security/rateLimit');

/**
 * Framework-free request handling: dispatch({method, path, headers, body, ip}) -> {status, body, headers}.
 * The Express file is only a thin adapter around this, so everything that matters (validation, rate limits, auth, permission checks,
 * error shapes) is tested here without a network.
 */
class ValidationError extends Error { constructor(message) { super(message); this.status = 400; this.code = 'VALIDATION'; } }
const str = (v, name, { min = 1, max = 200 } = {}) => { if (typeof v !== 'string' || v.length < min || v.length > max) throw new ValidationError(`${name} is required (${min}-${max} characters).`); return v; };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidParam = (v, name) => { if (!UUID.test(String(v))) throw new ValidationError(`${name} is not valid.`); return v; };
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

function createDispatcher({ auth, store, config, agency = null, staff = null, activity = null, attendance = null, tasks = null, chat = null, documents = null, email = null, now = () => Date.now(), onError = () => {} }) {

  const loginLimiter = createRateLimiter({ max: config.loginRatePerMinute || 10, windowSec: 60, now });
  const refreshLimiter = createRateLimiter({ max: 60, windowSec: 60, now });
  const activityLimiter = createRateLimiter({ max: config.activityRatePerMinute || 60, windowSec: 60, now });
  const heartbeatLimiter = createRateLimiter({ max: config.heartbeatRatePerMinute || 20, windowSec: 60, now });
  const limited = async (key, limiter, fn) => { const hit = limiter.hit(key); if (!hit.allowed) return { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly.' } }, headers: { 'Retry-After': String(hit.retryAfterSec) } }; return fn(); };
  const chatLimiter = createRateLimiter({ max: config.chatRatePerMinute || 120, windowSec: 60, now });
  const docLimiter = createRateLimiter({ max: config.documentRatePerMinute || 30, windowSec: 60, now });
  const oauthPage = (r) => ({ status: r.ok ? 200 : 400, html: `<!doctype html><html lang="en"><meta charset="utf-8"><title>Email connection</title><body style="font-family:Arial,sans-serif;max-width:520px;margin:60px auto;padding:0 20px"><h2 style="color:${r.ok ? '#166534' : '#991b1b'}">${r.ok ? 'Connected' : 'Not connected'}</h2><p>${String(r.message).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))}</p><p>You can close this window and return to the application.</p></body></html>`, body: null, headers: { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' } });
  const emailAuthLimiter = createRateLimiter({ max: config.emailAuthRatePerMinute || 10, windowSec: 60, now });
  const emailSendLimiter = createRateLimiter({ max: config.emailSendRatePerMinute || 30, windowSec: 60, now });
  const ok = (body, status = 200) => ({ status, body });

  const routes = [
    { method: 'GET', path: '/api/health', public: true, noHttpsCheck: true, run: async () => ok({ ok: true, time: new Date(now()).toISOString() }) },
    { method: 'GET', path: '/api/setup/status', public: true, run: async () =>
      ok({ canRegister: !!config.setupKey && !(await store.ownerSetupComplete()) }) },
    { method: 'POST', path: '/api/setup/owner', public: true, run: async ({ body, ip }) =>
      limited(`setup:${ip}`, loginLimiter, async () => {
        const b = obj(body);
        if (!config.setupKey || await store.ownerSetupComplete()) {
          throw new AuthError('SETUP_CLOSED', 'Owner registration is closed. Please sign in.', 409);
        }
        if (typeof b.setupKey !== 'string' || !timingSafeEqual(digest(b.setupKey.trim()), digest(config.setupKey))) {
          throw new AuthError('SETUP_KEY', 'Invalid setup code.', 403);
        }
        const username = str(b.username, 'Username', { min: 3, max: 40 }).trim();
        const fullName = str(b.fullName, 'Full name', { max: 120 }).trim();
        const password = str(b.password, 'Password');
        if (!fullName || !/^[a-z0-9._-]{3,40}$/i.test(username)) throw new ValidationError('Enter a name and a valid username.');
        const weak = passwordPolicyError(password, username);
        if (weak) throw new ValidationError(weak);
        try { await createOwner(store, { username, fullName, password }); }
        catch (err) {
          if (err.code === 'SETUP_CLOSED') throw new AuthError(err.code, err.message, 409);
          if (err.message === 'Username already exists.') throw new ValidationError(err.message);
          throw err;
        }
        return ok({ registered: true }, 201);
      }) },
    { method: 'POST', path: '/api/auth/login', public: true, run: async ({ body, ip }) => {
      const hit = loginLimiter.hit(`login:${ip}`);
      if (!hit.allowed) return { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } }, headers: { 'Retry-After': String(hit.retryAfterSec) } };
      const b = obj(body); const d = obj(b.device);
      const r = await auth.login({ username: str(b.username, 'username', { max: 100 }), password: str(b.password, 'password', { max: 200 }), device: { id: typeof d.id === 'string' ? d.id : undefined, name: typeof d.name === 'string' ? d.name : '', platform: typeof d.platform === 'string' ? d.platform : '' }, ip });
      return ok(r);
    } },
    { method: 'POST', path: '/api/auth/refresh', public: true, run: async ({ body, ip }) => {
      const hit = refreshLimiter.hit(`refresh:${ip}`);
      if (!hit.allowed) return { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } }, headers: { 'Retry-After': String(hit.retryAfterSec) } };
      const b = obj(body);
      return ok(await auth.refresh({ refreshToken: str(b.refreshToken, 'refreshToken', { max: 200 }), deviceId: typeof b.deviceId === 'string' ? b.deviceId : undefined }));
    } },
    { method: 'POST', path: '/api/auth/logout', public: true, run: async ({ body }) => { await auth.logout({ refreshToken: str(obj(body).refreshToken, 'refreshToken', { max: 200 }) }); return ok({ ok: true }); } },
    { method: 'GET', path: '/api/auth/me', allowMustChange: true, run: async ({ principal }) => ok({ user: principal }) },   // also while a password change is pending: the desktop reads its own account to revalidate
    { method: 'POST', path: '/api/auth/change-password', allowMustChange: true, run: async ({ principal, body }) => {
      const b = obj(body); await auth.changePassword(principal, { oldPassword: str(b.oldPassword, 'oldPassword', { max: 200 }), newPassword: str(b.newPassword, 'newPassword', { max: 200 }) }); return ok({ ok: true });
    } },
    { method: 'GET', path: '/api/devices', run: async ({ principal }) => { auth.require(principal, 'staff', 'view'); return ok({ devices: await store.listDevices() }); } },
    { method: 'POST', path: '/api/devices/:id/revoke', run: async ({ principal, params }) => { await auth.revokeDevice(principal, uuidParam(params.id, 'device id')); return ok({ ok: true }); } },
    { method: 'POST', path: '/api/users/:id/reset-password', run: async ({ principal, params, body }) => { await auth.adminResetPassword(principal, uuidParam(params.id, 'user id'), str(obj(body).temporaryPassword, 'temporaryPassword', { max: 200 })); return ok({ ok: true }); } },
    { method:'POST',path:'/api/users/:id/remove',run:async({principal,params})=>{await auth.removeStaff(principal,uuidParam(params.id,'user id'));return ok({ok:true})}},
    { method: 'POST', path: '/api/users/:id/active', run: async ({ principal, params, body }) => { const a = obj(body).active; if (typeof a !== 'boolean') throw new ValidationError('active must be true or false.'); await auth.setUserActive(principal, uuidParam(params.id, 'user id'), a); return ok({ ok: true }); } }
  ].concat(staff ? [
    { method: 'GET', path: '/api/users', run: async ({ principal }) => ok({ users: await staff.listUsers(principal) }) },
    { method: 'GET', path: '/api/roles', run: async ({ principal }) => ok({ roles: await staff.listRoles(principal), modules: require('../security/modules').MODULES, capabilities: staff.CAPABILITIES }) },
    { method: 'POST', path: '/api/users', run: async ({ principal, body }) => {
      const b = obj(body);
      const r = await staff.createUser(principal, { username: str(b.username, 'username', { max: 40 }), fullName: str(b.fullName, 'fullName', { max: 120 }), email: typeof b.email === 'string' ? b.email.slice(0, 200) : null, phone: typeof b.phone === 'string' ? b.phone.slice(0, 40) : null, roleId: uuidParam(b.roleId, 'roleId'),
        temporaryPassword: str(b.temporaryPassword, 'temporaryPassword', { max: 200 }),
        mustChangePassword: b.mustChangePassword !== false, registeredVia: 'server' });
      return ok(r, r.existing ? 200 : 201);
    } },
    { method: 'POST', path: '/api/users/:id/profile', run: async ({ principal, params, body }) => { const b = obj(body); await staff.updateProfile(principal, uuidParam(params.id, 'user id'), { fullName: b.fullName === undefined ? undefined : str(b.fullName, 'fullName', { max: 120 }), email: b.email === undefined ? undefined : (b.email === null ? null : String(b.email).slice(0, 200)), phone: b.phone === undefined ? undefined : (b.phone === null ? null : String(b.phone).slice(0, 40)) }); return ok({ ok: true }); } },
    { method: 'GET', path: '/api/users/:id/sessions', run: async ({ principal, params }) => ok({ sessions: await auth.listUserSessions(principal, uuidParam(params.id, 'user id')) }) },
    { method: 'POST', path: '/api/users/:id/revoke-sessions', run: async ({ principal, params }) => ok(await auth.revokeUserSessions(principal, uuidParam(params.id, 'user id'))) },
    { method: 'POST', path: '/api/users/:id/role', run: async ({ principal, params, body }) => { await staff.changeRole(principal, uuidParam(params.id, 'user id'), uuidParam(obj(body).roleId, 'roleId')); return ok({ ok: true }); } },
    { method: 'POST', path: '/api/roles', run: async ({ principal, body }) => { const b = obj(body); return ok(await staff.createRole(principal, { name: str(b.name, 'name', { max: 60 }), description: typeof b.description === 'string' ? b.description : '', permissions: b.permissions, capabilities: b.capabilities === undefined ? [] : b.capabilities }), 201); } },
    { method: 'POST', path: '/api/roles/:id/permissions', run: async ({ principal, params, body }) => { const b = obj(body); const r = await staff.updateRole(principal, uuidParam(params.id, 'role id'), { permissions: b.permissions, capabilities: b.capabilities }); return ok({ ok: true, ...(r || {}) }); } }
  ] : []).concat(agency ? [
    { method:'POST', path:'/api/agency', run:async ({principal,body})=>ok(await agency(principal,obj(body))) }
  ] : []).concat(activity ? [
    { method: 'POST', path: '/api/activity', run: async ({ principal, body }) => {
      const hit = activityLimiter.hit(`activity:${principal.userId}`);
      if (!hit.allowed) return { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again shortly.' } }, headers: { 'Retry-After': String(hit.retryAfterSec) } };
      return ok(await activity.record(principal, obj(body).events));
    } },
    { method: 'POST', path: '/api/activity/list', run: async ({ principal, body }) => ok(await activity.list(principal, obj(body))) },
    { method: 'POST', path: '/api/activity/summary', run: async ({ principal, body }) => ok(await activity.summary(principal, obj(body))) },
    { method: 'POST', path: '/api/activity/prune', run: async ({ principal, body }) => ok(await activity.prune(principal, obj(body).olderThanDays)) },
    { method: 'POST', path: '/api/notifications/list', run: async ({ principal, body }) => ok(await activity.listNotifications(principal, obj(body))) },
    { method: 'GET', path: '/api/notifications/unread-count', run: async ({ principal }) => ok(await activity.unreadCount(principal)) },
    { method: 'POST', path: '/api/notifications/read', run: async ({ principal, body }) => ok(await activity.markRead(principal, obj(body))) }
  ] : []).concat(attendance ? [
    { method: 'POST', path: '/api/attendance/events', run: async ({ principal, body }) => limited(`att:${principal.userId}`, activityLimiter, async () => ok(await attendance.recordEvents(principal, obj(body).events))) },
    { method: 'POST', path: '/api/attendance/segments', run: async ({ principal, body }) => limited(`att:${principal.userId}`, activityLimiter, async () => ok(await attendance.recordSegments(principal, obj(body).segments))) },
    { method: 'POST', path: '/api/attendance/heartbeat', run: async ({ principal, body }) => limited(`hb:${principal.userId}`, heartbeatLimiter, async () => ok(await attendance.heartbeat(principal, obj(body)))) },
    { method: 'POST', path: '/api/attendance/register', run: async ({ principal, body }) => ok(await attendance.register(principal, obj(body))) },
    { method: 'GET', path: '/api/attendance/live', run: async ({ principal }) => ok(await attendance.live(principal)) },
    { method: 'POST', path: '/api/attendance/report', run: async ({ principal, body }) => ok(await attendance.report(principal, obj(body))) },
    { method: 'GET', path: '/api/attendance/settings', run: async ({ principal }) => ok(await attendance.getSettings(principal)) },
    { method: 'POST', path: '/api/attendance/settings', run: async ({ principal, body }) => ok(await attendance.setSettings(principal, obj(body))) },
    { method: 'GET', path: '/api/tasks', run: async ({ principal }) => ok(await tasks.list(principal)) },
    { method: 'POST', path: '/api/tasks/create', run: async ({ principal, body }) => ok(await tasks.create(principal, obj(body))) },
    { method: 'POST', path: '/api/tasks/act', run: async ({ principal, body }) => ok(await tasks.act(principal, obj(body))) },
    { method: 'POST', path: '/api/tasks/comment', run: async ({ principal, body }) => ok(await tasks.comment(principal, obj(body))) },
    { method: 'POST', path: '/api/tasks/notes', run: async ({ principal, body }) => ok(await tasks.notes(principal, obj(body))) },
    { method: 'GET', path: '/api/attendance/corrections', run: async ({ principal }) => ok(await attendance.listCorrections(principal)) },
    { method: 'POST', path: '/api/attendance/corrections', run: async ({ principal, body }) => ok(await attendance.requestCorrection(principal, obj(body))) },
    { method: 'POST', path: '/api/attendance/corrections/decide', run: async ({ principal, body }) => ok(await attendance.decideCorrection(principal, obj(body))) }
  ] : []).concat(chat ? [
    { method: 'POST', path: '/api/chat/conversations/direct', run: async ({ principal, body }) => ok(await chat.openDirect(principal, obj(body).userId)) },
    { method: 'POST', path: '/api/chat/groups', run: async ({ principal, body }) => ok(await chat.createGroup(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/groups/update', run: async ({ principal, body }) => ok(await chat.updateGroup(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/groups/members', run: async ({ principal, body }) => ok(await chat.changeMembers(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/messages/send', run: async ({ principal, body }) => limited(`chat:${principal.userId}`, chatLimiter, async () => ok(await chat.send(principal, obj(body)))) },
    { method: 'POST', path: '/api/chat/messages/list', run: async ({ principal, body }) => ok(await chat.listMessages(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/messages/edit', run: async ({ principal, body }) => limited(`chat:${principal.userId}`, chatLimiter, async () => ok(await chat.edit(principal, obj(body)))) },
    { method: 'POST', path: '/api/chat/messages/history', run: async ({ principal, body }) => ok(await chat.history(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/messages/delete', run: async ({ principal, body }) => ok(await chat.delete(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/messages/pin', run: async ({ principal, body }) => ok(await chat.pin(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/messages/forward', run: async ({ principal, body }) => limited(`chat:${principal.userId}`, chatLimiter, async () => ok(await chat.forward(principal, obj(body)))) },
    { method: 'POST', path: '/api/chat/messages/report', run: async ({ principal, body }) => ok(await chat.report(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/read', run: async ({ principal, body }) => ok(await chat.markRead(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/delivered', run: async ({ principal, body }) => ok(await chat.markDelivered(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/unread', run: async ({ principal, body }) => ok(await chat.markUnread(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/sync', run: async ({ principal, body }) => ok(await chat.sync(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/search', run: async ({ principal, body }) => ok(await chat.search(principal, obj(body))) },
    { method: 'GET', path: '/api/chat/admin/groups', run: async ({ principal }) => ok(await chat.adminGroups(principal)) },
    { method: 'POST', path: '/api/chat/admin/read', run: async ({ principal, body }) => ok(await chat.adminRead(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/reports/list', run: async ({ principal, body }) => ok(await chat.reports(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/reports/resolve', run: async ({ principal, body }) => ok(await chat.resolveReport(principal, obj(body))) },
    { method: 'GET', path: '/api/chat/settings', run: async ({ principal }) => ok(await chat.getSettings(principal)) },
    { method: 'POST', path: '/api/chat/settings', run: async ({ principal, body }) => ok(await chat.setSettings(principal, obj(body))) },
    { method: 'POST', path: '/api/chat/retention/run', run: async ({ principal }) => ok(await chat.runRetention(principal)) },
    {method:'GET',path:'/api/chat/profile',run:async({principal})=>ok(await chat.profile(principal))},
    {method:'POST',path:'/api/chat/profile',run:async({principal,body})=>ok(await chat.profile(principal,obj(body)))},
    {method:'POST',path:'/api/chat/hide',run:async({principal,body})=>ok(await chat.hide(principal,obj(body)))},
    {method:'POST',path:'/api/chat/groups/remove',run:async({principal,body})=>ok(await chat.removeGroup(principal,obj(body)))},
    { method: 'GET', path: '/api/chat/people', run: async ({ principal }) => ok(await chat.people(principal)) },
    { method: 'GET', path: '/api/chat/online', run: async ({ principal }) => ok(await chat.onlineList(principal)) },
    { method: 'GET', path: '/api/chat/conversations', run: async ({ principal }) => ok(await chat.listConversations(principal)) }
  ] : []).concat(documents ? [
    { method: 'POST', path: '/api/documents/upload', run: async ({ principal, body }) => limited(`doc:${principal.userId}`, docLimiter, async () => ok(await documents.upload(principal, obj(body)))) },
    { method: 'POST', path: '/api/documents/list', run: async ({ principal, body }) => ok(await documents.list(principal, obj(body))) },
    { method: 'POST', path: '/api/documents/changes', run: async ({ principal, body }) => ok(await documents.changes(principal, obj(body))) },
    { method: 'POST', path: '/api/documents/delete', run: async ({ principal, body }) => ok(await documents.remove(principal, obj(body))) },
    { method: 'GET', path: '/api/documents/:id/download', run: async ({ principal, params }) => { const r = await documents.download(principal, { id: params.id }); return { status: 200, file: r.file, body: null }; } }
  ] : []).concat(email ? [
    { method: 'GET', path: '/api/email/overview', run: async ({ principal }) => ok(await email.overview(principal)) },
    { method: 'POST', path: '/api/email/oauth/start', run: async ({ principal, body }) => limited(`eo:${principal.userId}`, emailAuthLimiter, async () => ok(await email.startOAuth(principal, obj(body)))) },
    { method: 'GET', path: '/api/email/oauth/callback', public: true, run: async ({ query, ip }) => { const hit = emailAuthLimiter.hit(`ocb:${ip}`); if (!hit.allowed) return oauthPage({ ok: false, message: 'Too many attempts. Try again shortly.' }); return oauthPage(await email.completeOAuth({ code: query.code, state: query.state, error: query.error })); } },
    { method: 'POST', path: '/api/email/accounts/disconnect', run: async ({ principal, body }) => ok(await email.disconnect(principal, obj(body))) },
    { method: 'POST', path: '/api/email/accounts/default', run: async ({ principal, body }) => ok(await email.setDefault(principal, obj(body))) },
    { method: 'POST', path: '/api/email/accounts/api', run: async ({ principal, body }) => ok(await email.addApiAccount(principal, obj(body))) },
    { method: 'POST', path: '/api/email/accounts/smtp', run: async ({ principal, body }) => ok(await email.addSmtp(principal, obj(body))) },
    { method: 'POST', path: '/api/email/send', run: async ({ principal, body }) => limited(`es:${principal.userId}`, emailSendLimiter, async () => ok(await email.send(principal, obj(body)))) },
    { method: 'POST', path: '/api/email/retry', run: async ({ principal, body }) => limited(`es:${principal.userId}`, emailSendLimiter, async () => ok(await email.retry(principal, obj(body)))) },
    { method: 'POST', path: '/api/email/resend', run: async ({ principal, body }) => limited(`es:${principal.userId}`, emailSendLimiter, async () => ok(await email.resend(principal, obj(body)))) },
    { method: 'POST', path: '/api/email/messages/list', run: async ({ principal, body }) => ok(await email.listMessages(principal, obj(body))) },
    { method: 'POST', path: '/api/email/messages/get', run: async ({ principal, body }) => ok(await email.getMessage(principal, obj(body))) },
    { method: 'GET', path: '/api/email/templates', run: async ({ principal }) => ok(await email.listTemplates(principal)) },
    { method: 'POST', path: '/api/email/templates/save', run: async ({ principal, body }) => ok(await email.saveTemplate(principal, obj(body))) },
    { method: 'POST', path: '/api/email/templates/delete', run: async ({ principal, body }) => ok(await email.deleteTemplate(principal, obj(body))) },
    { method: 'POST', path: '/api/email/templates/render', run: async ({ principal, body }) => ok(await email.renderTemplate(principal, obj(body))) },
    { method: 'POST', path: '/api/email/inbox/sync', run: async ({ principal, body }) => limited(`ei:${principal.userId}`, emailAuthLimiter, async () => ok(await email.syncInbox(principal, obj(body)))) },
    { method: 'POST', path: '/api/email/inbox/list', run: async ({ principal, body }) => ok(await email.listInbox(principal, obj(body))) }
  ] : []).map((r) => ({ ...r, parts: r.path.split('/') }));

  function match(method, path) {
    const parts = path.split('/');
    for (const r of routes) {
      if (r.method !== method || r.parts.length !== parts.length) continue;
      const params = {}; let hit = true;
      r.parts.forEach((p, i) => { if (p.startsWith(':')) params[p.slice(1)] = parts[i]; else if (p !== parts[i]) hit = false; });
      if (hit) return { route: r, params };
    }
    return null;
  }

  async function dispatch(req) {
    const headers = Object.fromEntries(Object.entries(req.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const noStore = { 'Cache-Control': 'no-store' };
    try {
      const m = match(String(req.method || '').toUpperCase(), String(req.path || '').replace(/\/+$/, '') || '/');
      if (!m) return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found.' } }, headers: noStore };
      if (config.requireHttps && !m.route.noHttpsCheck && headers['x-forwarded-proto'] !== 'https') return { status: 426, body: { error: { code: 'HTTPS_REQUIRED', message: 'HTTPS is required.' } }, headers: noStore };
      let principal = null;
      if (!m.route.public) {
        const h = String(headers.authorization || '');
        if (!/^Bearer\s+\S+$/i.test(h)) throw new AuthError('NO_TOKEN', 'Authentication required.');
        principal = await auth.authenticate(h.replace(/^Bearer\s+/i, ''));
        if (principal.mustChangePassword && !m.route.allowMustChange) throw new AuthError('PASSWORD_CHANGE_REQUIRED', 'You must change your password first.', 403);
      }
      const out = await m.route.run({ body: req.body, query: req.query || {}, ip: req.ip || 'unknown', principal, params: m.params, headers });
      // A monitoring outage must not make a completed payment look unsuccessful.
      try { await require('../activity/operation').recordOperation(activity,m.route,principal,req.body,out,now); }
      catch { onError(new Error('Could not save staff activity.')); }
      return { ...out, headers: { ...noStore, ...(out.headers || {}) } };
    } catch (e) {
      if (e instanceof AuthError || e instanceof ValidationError || e instanceof ActivityError || e instanceof AttendanceError || e instanceof ChatError || e instanceof DocumentError || e instanceof EmailError) return { status: e.status, body: { error: { code: e.code, message: e.message, ...(e.retryAfterSec ? { retryAfterSec: e.retryAfterSec } : {}) } }, headers: { ...noStore, ...(e.retryAfterSec ? { 'Retry-After': String(e.retryAfterSec) } : {}) } };
      onError(e);                                                                       // logged with the stack on the server only
      return { status: 500, body: { error: { code: 'INTERNAL', message: 'Something went wrong.' } }, headers: noStore };   // never leaks internals
    }
  }
  return { dispatch };
}
module.exports = { createDispatcher, ValidationError };
