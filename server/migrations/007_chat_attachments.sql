-- 007: chat messages can carry attachments (references to documents uploaded with module = 'chat' and record_ref = the conversation id).
ALTER TABLE chat_messages ADD COLUMN attachments jsonb;
