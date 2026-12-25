const { UUID } = require('../activity/activityCore');
const { AuthError } = require('../services/authService');

const fail = (message, code = 'VALIDATION', status = 400) => { throw new AuthError(code, message, status); };
// action -> [who may do it, statuses it is allowed from, resulting status]
const ACTIONS = {
  start: ['assignee', ['pending', 'rejected'], 'in_progress'],
  submit: ['assignee', ['in_progress'], 'review'],
  approve: ['manager', ['review'], 'completed'],
  reject: ['manager', ['review'], 'rejected'],
};

function createTaskService({ store, users, auth, notify = async () => 0, now = () => Date.now() }) {
  const isManager = (p) => auth.hasCapability(p, 'approve_requests');
  const stamp = () => new Date(now()).toISOString();
  const note = (taskId, p, body) => store.addNote({ taskId, authorId: p.userId, authorName: p.fullName, body, at: stamp() });
  /** Best effort: a failed notification never undoes the task change. */
  const tell = async (ids, n, p, task) => {
    try { await notify(ids.filter((id) => id !== p.userId), { ...n, ref: { module: 'tasks', id: task.id }, dedupeKey: `task:${task.id}:${n.type}:${now()}` }); } catch (_) { /* ignored */ }
  };
  async function reviewers() {
    const [list, roles] = await Promise.all([users.listUsers(), users.listRoles()]);
    const ok = new Set(roles.filter((r) => r.isOwner || (r.capabilities || []).includes('approve_requests')).map((r) => r.id));
    return list.filter((u) => u.isActive && ok.has(u.roleId)).map((u) => u.id);
  }
  async function visible(p, id) {
    if (!UUID.test(String(id))) fail('id must be a UUID.');
    const task = await store.get(String(id).toLowerCase());
    if (!task || (task.assigneeId !== p.userId && !isManager(p))) fail('Task not found.', 'NOT_FOUND', 404);
    return task;
  }

  async function create(p, b = {}) {
    if (!isManager(p)) fail('You do not have permission to assign tasks.', 'FORBIDDEN', 403);
    const title = String(b.title || '').trim(); const details = String(b.details || '').trim();
    const priority = b.priority || 'normal'; const dueDate = b.dueDate || null;
    if (!UUID.test(String(b.id))) fail('id must be a UUID.');
    if (title.length < 3 || title.length > 150 || details.length > 2000) fail('Give a title of 3 to 150 characters (details up to 2000).');
    if (!['low', 'normal', 'high'].includes(priority)) fail('Priority is not valid.');
    if (dueDate && !(/^\d{4}-\d{2}-\d{2}$/.test(dueDate) && Number.isFinite(Date.parse(dueDate)))) fail('Deadline is not a date.');
    const assignee = (await users.listUsers()).find((u) => u.id === b.assigneeId && u.isActive);
    if (!assignee) fail('Choose an active staff member.');
    const added = await store.add({ id: b.id.toLowerCase(), title, details, priority, dueDate, assigneeId: assignee.id, assigneeName: assignee.fullName, createdBy: p.userId, status: 'pending', createdAt: stamp() });
    if (added) await tell([assignee.id], { type: 'task_assigned', title: 'New task assigned', body: title }, p, { id: b.id.toLowerCase() });
    return { ok: true };
  }
  /** Staff see their own tasks, managers see all. "overdue" is worked out here, never stored. */
  async function list(p) {
    const today = stamp().slice(0, 10);
    const tasks = await store.list(isManager(p) ? null : p.userId);
    // The assignment picker excludes the current user. Resolve names only for
    // creators of tasks already visible to the caller, without returning the directory.
    const creators = new Set(tasks.map(t => t.createdBy));
    const names = new Map();
    if (creators.size) {
      for (const u of await users.listUsers()) if (creators.has(u.id)) names.set(u.id, u.fullName);
    }
    return { canManage: isManager(p), tasks: tasks.map((t) => ({ ...t, createdByName: names.get(t.createdBy) || null, overdue: !!t.dueDate && t.dueDate < today && !['completed', 'review'].includes(t.status) })) };
  }
  async function act(p, b = {}) {
    const rule = ACTIONS[b.action];
    if (!rule) fail('Unknown action.');
    const task = await visible(p, b.id);
    const [who, from, to] = rule;
    if (who === 'assignee' ? task.assigneeId !== p.userId : !isManager(p)) fail('You do not have permission to do that.', 'FORBIDDEN', 403);
    if (who === 'manager' && task.assigneeId === p.userId && !p.isOwner) fail('You cannot review your own task.', 'FORBIDDEN', 403);
    const reason = String(b.note || '').trim().slice(0, 1000);
    if (b.action === 'reject' && !reason) fail('Say what needs to be corrected.');
    if (!from.includes(task.status) || !(await store.setStatus(task.id, task.status, to))) fail('The task has changed. Refresh and try again.', 'CONFLICT', 409);
    await note(task.id, p, reason ? `${b.action}: ${reason}` : b.action);
    if (b.action === 'submit') await tell(await reviewers(), { type: 'task_review', title: 'Task waiting for review', body: `${p.fullName}: ${task.title}` }, p, task);
    if (b.action === 'approve' || b.action === 'reject') await tell([task.assigneeId], { type: 'task_decision', title: b.action === 'approve' ? 'Task approved' : 'Task needs correction', body: task.title }, p, task);
    return { ok: true, status: to };
  }
  async function comment(p, b = {}) {
    const task = await visible(p, b.id);
    const body = String(b.body || '').trim();
    if (!body || body.length > 1000) fail('Write a comment of up to 1000 characters.');
    await note(task.id, p, body);
    return { ok: true };
  }
  const notes = async (p, b = {}) => ({ notes: await store.listNotes((await visible(p, b.id)).id) });
  return { create, list, act, comment, notes };
}
module.exports = { createTaskService };
