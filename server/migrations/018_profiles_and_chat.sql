ALTER TABLE users ADD COLUMN removed_at timestamptz,
 ADD COLUMN display_name text, ADD COLUMN avatar text,
 ADD CONSTRAINT removed_staff_inactive CHECK (removed_at IS NULL OR NOT is_active);
ALTER TABLE conversation_members ADD COLUMN hidden boolean NOT NULL DEFAULT false;
ALTER TABLE chat_messages ADD COLUMN hidden_for uuid[] NOT NULL DEFAULT '{}';
