const { createTaskService } = require('../tasks/taskService');
const { createMemoryTaskStore } = require('../tasks/taskStores');

const id = '33333333-3333-4333-8333-333333333333';
const staff = { userId: 'a', fullName: 'Ali' }; const other = { userId: 'z', fullName: 'Zed' }; const boss = { userId: 'b', fullName: 'Boss', manager: true };
const sent = [];
const make = () => createTaskService({ store: createMemoryTaskStore(), notify: async (ids, n) => { sent.push([ids, n.type]); }, users: { listUsers: async () => [{ id: 'a', fullName: 'Ali', isActive: true, roleId: 'r1' }, { id: 'b', fullName: 'Boss', isActive: true, roleId: 'r2' }], listRoles: async () => [{ id: 'r1' }, { id: 'r2', capabilities: ['approve_requests'] }] }, auth: { hasCapability: (p) => !!p.manager }, now: () => Date.parse('2026-12-09T10:00:00Z') });

it('assign, review cycle, permissions and history', async () => {
  const s = make();
  const task = { id, title: 'Call customer', assigneeId: 'a', dueDate: '2026-12-01' };
  await expect(s.create(staff, task)).rejects.toThrow(/permission/);
  await s.create(boss, task); await s.create(boss, task);
  expect((await s.list(staff)).tasks).toHaveLength(1);
  expect((await s.list(staff)).tasks[0].overdue).toBe(true);
  expect((await s.list(other)).tasks).toHaveLength(0);
  await expect(s.comment(other, { id, body: 'hi' })).rejects.toThrow(/not found/);
  await expect(s.act(staff, { id, action: 'submit' })).rejects.toThrow(/changed/);
  await s.act(staff, { id, action: 'start' }); await s.act(staff, { id, action: 'submit' });
  await expect(s.act(staff, { id, action: 'approve' })).rejects.toThrow(/permission/);
  await expect(s.act(boss, { id, action: 'reject' })).rejects.toThrow(/corrected/);
  await s.act(boss, { id, action: 'reject', note: 'Add details' });
  await s.act(staff, { id, action: 'start' }); await s.act(staff, { id, action: 'submit' });
  expect((await s.act(boss, { id, action: 'approve' })).status).toBe('completed');
  expect((await s.notes(staff, { id })).notes).toHaveLength(6);
  expect(sent.map(([ids, type]) => `${type}:${ids}`)).toEqual(['task_assigned:a', 'task_review:b', 'task_decision:a', 'task_review:b', 'task_decision:a']);
});
