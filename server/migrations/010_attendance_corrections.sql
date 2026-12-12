-- 010: attendance correction requests. The original events are never edited; a decision is stored beside the request.
CREATE TABLE attendance_corrections (
  id uuid PRIMARY KEY, user_id uuid NOT NULL, user_name text NOT NULL, day date NOT NULL,
  time_in text NOT NULL, time_out text NOT NULL, reason text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  created_at timestamptz NOT NULL, decided_by uuid, decided_at timestamptz, decision_note text
);
CREATE INDEX attendance_corrections_user ON attendance_corrections (user_id, created_at DESC);
