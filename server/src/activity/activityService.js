const crypto = require('crypto');
const { checkEvent } = require('./activityCore');
const { AuthError } = require('../services/authService');

class ActivityError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }
const MONITOR = 'view_staff_monitoring';
const MAX_BATCH = 200;
/** Actions that also raise a notification for the people allowed to monitor staff (never for the person who did it). */
const ALERTS = {
  'booking.created': { type: 'booking_new', title: 'New booking' },
  'booking.updated': { type: 'booking_update', title: 'Booking updated' },
  'booking.cancelled': { type: 'booking_update', title: 'Booking cancelled' },
  'payment.received': { type: 'customer_payment', title: 'Customer payment received' },
  'supplier_payment.added': { type: 'supplier_payment', title: 'Supplier payment recorded' },
  'sync.failed': { type: 'sync_failure', title: 'Synchronization failed' },
  'approval.requested': { type: 'approval_request', title: 'Approval requested' }
};

/**
 * Staff activity (append-only) and notifications. `store` = activity store, `users` = the main store (to find who may be told),
 * `publish(userId, message)` is called after a notification is saved so a real-time channel can push it (Phase 7); it must never throw.
 */
function createActivityService({ store, users, auth, now = () => Date.now(), publish = () => {} }) {
  const iso = () => new Date(now()).toISOString();
  const canMonitor = (p) => auth.hasCapability(p, MONITOR);
  const safePublish = (userId, msg) => { try { publish(userId, msg); } catch (_) { /* real-time push is best effort; the saved notification is the truth */ } };

  async function audit(action, actor, detail) { if (users.appendAudit) await users.appendAudit({ at: iso(), actor_id: actor, action, entity: 'activity', entity_id: null, detail }); }

  async function notify(userIds, { type, title, body = '', ref = null, dedupeKey = null }) {
    let sent = 0;
    for (const userId of [...new Set(userIds)]) {
      const n = { id: crypto.randomUUID(), userId, type, title, body, ref, dedupeKey, createdAt: iso() };
      if (await store.addNotification(n)) { sent += 1; safePublish(userId, { kind: 'notification', notification: { ...n, readAt: null } }); }
    }
    return sent;
  }

  async function monitorRecipients(exceptUserId) {
    const [list, roles] = await Promise.all([users.listUsers(), users.listRoles()]);
    const allowed = new Set(roles.filter((r) => r.isOwner || (r.capabilities || []).includes(MONITOR)).map((r) => r.id));
    return list.filter((u) => u.isActive && allowed.has(u.roleId) && u.id !== exceptUserId).map((u) => u.id);
  }

  /** Staff record their own work. The person and device come from the verified session; whatever the client says about them is ignored. */
  async function record(principal, events) {
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_BATCH) throw new ActivityError('VALIDATION', `Send 1 to ${MAX_BATCH} events.`);
    const results = []; const valid = [];
    for (const raw of events) {
      const c = checkEvent(raw, now());
      if (!c.ok) { results.push({ id: raw && raw.id ? String(raw.id) : null, status: 'rejected', reason: c.reason }); continue; }
      valid.push({ ...c.event, userId: principal.userId, userName: principal.fullName, deviceId: principal.deviceId });
    }
    const seen = new Set(); const unique = [];
    for (const e of valid) { if (seen.has(e.id)) results.push({ id: e.id, status: 'duplicate' }); else { seen.add(e.id); unique.push(e); } }
    const { duplicates } = unique.length ? await store.appendEvents(unique) : { duplicates: [] };
    const dup = new Set(duplicates);
    for (const e of unique) results.push({ id: e.id, status: dup.has(e.id) ? 'duplicate' : 'recorded' });
    const fresh = unique.filter((e) => !dup.has(e.id) && e.success && ALERTS[e.action]);
    if (fresh.length) {
      const to = await monitorRecipients(principal.userId);
      for (const e of fresh) await notify(to, { ...ALERTS[e.action], body: `${principal.fullName}${e.recordRef ? ' - ' + e.recordRef : ''}`, ref: { module: e.module, id: e.recordRef }, dedupeKey: `act:${e.id}` });
    }
    return { results, recorded: results.filter((r) => r.status === 'recorded').length };
  }

  function filters(principal, f = {}) {
    const out = {};
    const dateOf = (v, name) => { if (v === undefined || v === null || v === '') return undefined; if (!Number.isFinite(Date.parse(v))) throw new ActivityError('VALIDATION', `${name} is not a date.`); return new Date(v).toISOString(); };
    out.from = dateOf(f.from, 'from'); out.to = dateOf(f.to, 'to');
    for (const k of ['module', 'action']) if (f[k] !== undefined && f[k] !== null && f[k] !== '') { if (typeof f[k] !== 'string' || f[k].length > 60) throw new ActivityError('VALIDATION', `${k} is not valid.`); out[k] = f[k]; }
    if (f.success !== undefined && f.success !== null) out.success = !!f.success;
    if (f.userId) out.userId = String(f.userId);
    if (f.limit) out.limit = Math.min(Math.max(parseInt(f.limit, 10) || 50, 1), 200);
    if(Number.isSafeInteger(f.offset)&&f.offset>0)out.offset=f.offset;
    if (f.before) out.before = parseInt(f.before, 10) || undefined;
    // Without the monitoring right a person sees only their own work, whatever they ask for.
    if (!canMonitor(principal)) { if (out.userId && out.userId !== principal.userId) throw new AuthError('FORBIDDEN', 'You do not have permission to do that.', 403); out.userId = principal.userId; }
    return out;
  }
  async function list(principal, f) { const q = filters(principal, f); if (canMonitor(principal) && q.userId !== principal.userId) await audit('activity.viewed', principal.userId, { userId: q.userId || 'all' }); return store.listEvents(q); }
  async function summary(principal, f) {
    if(!canMonitor(principal)&&f?.userId===principal.userId)return store.summary(filters(principal,f));
    if (!canMonitor(principal)) throw new AuthError('FORBIDDEN', 'You do not have permission to do that.', 403);
    await audit('activity.summary_viewed', principal.userId, {}); return store.summary(filters(principal, f));
  }
  /** Retention: the only way old rows leave the log; Owner only, at least 30 days old, and it is audited. */
  async function prune(principal, olderThanDays) {
    if (!principal.isOwner) throw new AuthError('FORBIDDEN', 'Only the Owner can apply the retention policy.', 403);
    const d = Number(olderThanDays); if (!Number.isInteger(d) || d < 30) throw new ActivityError('VALIDATION', 'Keep at least 30 days.');
    const before = new Date(now() - d * 86400000).toISOString(); const removed = await store.pruneBefore(before);
    await audit('activity.pruned', principal.userId, { before, removed }); return { removed, before };
  }

  const listNotifications = (p, f = {}) => store.listNotifications(p.userId, { omitChat:true, unreadOnly: !!f.unreadOnly, limit: f.limit, before: f.before ? parseInt(f.before, 10) : undefined });
  const unreadCount = async (p) => ({ unread: await store.unreadCount(p.userId,true) });
  async function markRead(p, { ids, all }) {
    if (all === true) return { marked: await store.markAllRead(p.userId, iso()) };
    if (!Array.isArray(ids) || !ids.length || ids.length > 200 || ids.some((i) => typeof i !== 'string')) throw new ActivityError('VALIDATION', 'Send ids or all: true.');
    return { marked: await store.markRead(p.userId, ids, iso()) };
  }
  /** The person has looked at everything about one thing (e.g. read a conversation): its alerts are no longer unread. */
  const clearAbout = (userId, type, refModule, refId) => store.markReadWhere(userId, { type, refModule, refId }, iso());
  return { record, list, summary, prune, notify, clearAbout, listNotifications, unreadCount, markRead, ActivityError, ALERTS };
}
module.exports = { createActivityService, ActivityError };
