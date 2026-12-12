function createMemoryTaskStore() {
  const tasks = new Map(); const notes = [];
  return {
    async add(t) { if (tasks.has(t.id)) return false; tasks.set(t.id, { ...t }); return true; },
    async get(id) { return tasks.has(id) ? { ...tasks.get(id) } : null; },
    async list(userId) { return [...tasks.values()].filter((t) => !userId || t.assigneeId === userId).reverse().map((t) => ({ ...t })); },
    async setStatus(id, from, to) { const t = tasks.get(id); if (!t || t.status !== from) return false; t.status = to; return true; },
    async addNote(n) { notes.push({ ...n }); },
    async listNotes(taskId) { return notes.filter((n) => n.taskId === taskId).map((n) => ({ ...n })); },
  };
}

function createPgTaskStore(pool) {
  const SELECT = `SELECT id, title, details, priority, to_char(due_date,'YYYY-MM-DD') AS "dueDate", assignee_id AS "assigneeId", assignee_name AS "assigneeName", created_by AS "createdBy", status, created_at AS "createdAt" FROM staff_tasks`;
  const q = (sql, params) => pool.query(sql, params);
  return {
    async add(t) { return (await q('INSERT INTO staff_tasks (id,title,details,priority,due_date,assignee_id,assignee_name,created_by,status,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING', [t.id, t.title, t.details, t.priority, t.dueDate, t.assigneeId, t.assigneeName, t.createdBy, t.status, t.createdAt])).rowCount === 1; },
    async get(id) { return (await q(`${SELECT} WHERE id = $1`, [id])).rows[0] || null; },
    async list(userId) { return (await q(`${SELECT} WHERE ($1::uuid IS NULL OR assignee_id = $1) ORDER BY created_at DESC LIMIT 500`, [userId])).rows; },
    async setStatus(id, from, to) { return (await q('UPDATE staff_tasks SET status = $3 WHERE id = $1 AND status = $2', [id, from, to])).rowCount === 1; },
    async addNote(n) { await q('INSERT INTO staff_task_notes (task_id,author_id,author_name,body,at) VALUES ($1,$2,$3,$4,$5)', [n.taskId, n.authorId, n.authorName, n.body, n.at]); },
    async listNotes(taskId) { return (await q('SELECT author_name AS "authorName", body, at FROM staff_task_notes WHERE task_id = $1 ORDER BY seq', [taskId])).rows; },
  };
}
module.exports = { createMemoryTaskStore, createPgTaskStore };
