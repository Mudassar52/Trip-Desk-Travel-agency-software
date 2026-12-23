-- 011: staff tasks. Comments and status changes are append-only history.
CREATE TABLE staff_tasks (
  id uuid PRIMARY KEY, title text NOT NULL, details text NOT NULL, priority text NOT NULL CHECK (priority IN ('low','normal','high')),
  due_date date, assignee_id uuid NOT NULL, assignee_name text NOT NULL, created_by uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','in_progress','review','completed','rejected')), created_at timestamptz NOT NULL
);
CREATE INDEX staff_tasks_assignee ON staff_tasks (assignee_id, created_at DESC);
CREATE TABLE staff_task_notes (seq bigserial PRIMARY KEY, task_id uuid NOT NULL REFERENCES staff_tasks(id), author_id uuid NOT NULL, author_name text NOT NULL, body text NOT NULL, at timestamptz NOT NULL);
