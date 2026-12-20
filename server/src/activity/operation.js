const { randomUUID } = require('node:crypto');
const { actionFor } = require('../../business/electron/ipc/accessControl');
const { UUID } = require('./activityCore');
const commands = new Set(['approvals:decide', 'approvals:setConfig', 'approvals:cancel']);
const routes = {
  '/api/auth/login': 'session:login',
  '/api/tasks/create': 'tasks:create',
  '/api/tasks/act': 'tasks:update',
  '/api/tasks/comment': 'tasks:comment',
  '/api/users': 'staff:create',
  '/api/users/:id/remove': 'staff:remove',
  '/api/users/:id/active': 'staff:status',
  '/api/users/:id/role': 'staff:role',
  '/api/users/:id/profile': 'staff:update',
  '/api/chat/profile': 'profile:update',
};
// Record only the operation and a numeric or UUID reference. Never copy form data,
// contact details, chat contents, file bytes, passwords or error text into the feed.
async function recordOperation(activity, route, principal, body, response, now) {
  if (!activity || route.method !== 'POST') return;
  const r = response.body;
  let channel = routes[route.path],
    actor = principal;
  if (route.path === '/api/auth/login') actor = r?.user;
  if (route.path === '/api/agency') {
    channel = body?.channel;
    if (typeof channel !== 'string' || !/^([a-z][a-z0-9_]*:)+[a-z][a-z0-9_]*$/i.test(channel) || channel.length > 60)
      return;
    if (actionFor(channel) === 'view' && !commands.has(channel)) return;
    if (
      /^(reportHistory|savedFilters|notifications|desktop):/.test(channel) ||
      r?.data?.canceled ||
      r?.data?.updated === false
    )
      return;
    if (!r?.ok && ['Unknown operation.', 'Invalid request.'].includes(r?.error)) return;
  }
  if (!channel || !actor?.userId) return;
  const module = channel.split(':')[0];
  const record = r?.data?.id ?? r?.data?.bookingId ?? (Number.isSafeInteger(r?.data) ? r.data : null);
  const first = body?.args?.[0];
  const ref = record ?? (module === 'tasks' ? body?.id : actionFor(channel) !== 'create' ? (first?.id ?? first) : null);
  const recordRef = (typeof ref === 'string' && UUID.test(ref)) || Number.isSafeInteger(ref) ? String(ref) : null;
  const result = await activity.record(actor, [
    {
      id: randomUUID(),
      action: channel.replaceAll(':', '.'),
      module,
      recordRef,
      origin: 'online',
      success: r?.ok !== false,
      occurredAt: new Date(now()).toISOString(),
    },
  ]);
  if (result.recorded !== 1) throw Error('Activity event rejected');
}
module.exports = { recordOperation };
