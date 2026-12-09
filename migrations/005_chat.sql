-- 005: internal team chat (one-to-one and groups).
-- Direct conversations are unique per pair (direct_key = the two user ids, sorted). Messages are idempotent per sender + client_msg_id,
-- so a message typed offline and sent twice is stored once. rev_seq (one global counter) orders every change to a message (send, edit,
-- delete, pin) so a reconnecting device can ask "what changed since N". Read receipts are monotonic (read_seq); last_read_seq is the
-- person's own unread marker and may move back ("mark unread") without un-reading the message for the sender.
CREATE SEQUENCE chat_rev;

CREATE TABLE conversations (
  id               uuid PRIMARY KEY,
  kind             text NOT NULL CHECK (kind IN ('direct','group')),
  name             text,
  direct_key       text UNIQUE,
  only_admins_post boolean NOT NULL DEFAULT false,
  retention_days   integer CHECK (retention_days IS NULL OR retention_days >= 30),
  archived         boolean NOT NULL DEFAULT false,
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'direct' AND direct_key IS NOT NULL) OR (kind = 'group' AND name IS NOT NULL))
);

CREATE TABLE conversation_members (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  role            text NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
  joined_at       timestamptz NOT NULL DEFAULT now(),
  last_read_seq   bigint NOT NULL DEFAULT 0,
  read_seq        bigint NOT NULL DEFAULT 0,
  delivered_seq   bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX ix_members_user ON conversation_members (user_id);

CREATE TABLE chat_messages (
  seq             bigserial PRIMARY KEY,
  id              uuid NOT NULL UNIQUE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       uuid NOT NULL,
  client_msg_id   uuid NOT NULL,
  body            text NOT NULL,
  reply_to        uuid,
  forwarded_from  uuid,
  ref             jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  edited_at       timestamptz,
  deleted_at      timestamptz,
  deleted_by      uuid,
  pinned_at       timestamptz,
  pinned_by       uuid,
  rev_seq         bigint NOT NULL DEFAULT nextval('chat_rev'),
  UNIQUE (sender_id, client_msg_id)
);
CREATE INDEX ix_chat_conv ON chat_messages (conversation_id, seq);
CREATE INDEX ix_chat_rev ON chat_messages (rev_seq);

CREATE TABLE chat_message_edits (
  id         bigserial PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  old_body   text NOT NULL,
  edited_at  timestamptz NOT NULL
);
CREATE INDEX ix_chat_edits ON chat_message_edits (message_id);

CREATE TABLE chat_reports (
  id          uuid PRIMARY KEY,
  message_id  uuid NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  reporter_id uuid NOT NULL,
  reason      text NOT NULL,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_by uuid,
  resolved_at timestamptz,
  note        text,
  UNIQUE (message_id, reporter_id)
);

CREATE TABLE chat_settings (
  id   integer PRIMARY KEY CHECK (id = 1),
  data jsonb NOT NULL
);
