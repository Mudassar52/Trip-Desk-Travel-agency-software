-- 008: central email (Gmail API / Microsoft Graph over HTTPS, optional SMTP), history, logs, templates, optional inbox.
-- Secrets: refresh tokens and SMTP passwords are stored ENCRYPTED (AES-256-GCM, key from the environment) - never in plain text, never returned by the API.
-- Sending is claimed with one atomic UPDATE (status -> 'Sending') so two workers / two clicks can never send the same email twice.
CREATE TABLE email_accounts (
  id                uuid PRIMARY KEY,
  provider          text NOT NULL CHECK (provider IN ('gmail','outlook','smtp')),
  label             text NOT NULL,
  email             text NOT NULL,
  sender_name       text,
  status            text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','needs_reauth','disconnected')),
  scopes            jsonb NOT NULL DEFAULT '[]',
  inbox_enabled     boolean NOT NULL DEFAULT false,
  refresh_token_enc text,
  smtp              jsonb,
  is_default        boolean NOT NULL DEFAULT false,
  connected_by      uuid NOT NULL,
  last_error        text,
  last_error_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_email_accounts_email ON email_accounts (provider, lower(email)) WHERE status <> 'disconnected';

CREATE TABLE email_oauth_states (            -- one row per sign-in attempt: the CSRF "state", single use, short lived
  id         text PRIMARY KEY,               -- SHA-256 of the state value (the value itself is only in the browser link)
  user_id    uuid NOT NULL,
  provider   text NOT NULL,
  account_id uuid,
  verifier   text NOT NULL,                  -- PKCE verifier
  scopes     jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

CREATE TABLE email_messages (
  seq                 bigserial PRIMARY KEY,
  id                  uuid NOT NULL UNIQUE,
  account_id          uuid NOT NULL REFERENCES email_accounts(id),
  from_email          text NOT NULL,
  to_emails           jsonb NOT NULL,
  cc_emails           jsonb NOT NULL DEFAULT '[]',
  bcc_emails          jsonb NOT NULL DEFAULT '[]',
  subject             text NOT NULL,
  body_html           text,
  body_text           text,
  category            text,
  source              text NOT NULL DEFAULT 'manual',
  status              text NOT NULL CHECK (status IN ('Queued','Sending','Sent','Failed','Delivery Unknown')),
  retry_count         integer NOT NULL DEFAULT 0,
  next_retry_at       timestamptz,
  error_code          text,
  error_message       text,
  provider_message_id text,
  resend_of_id        uuid,
  related_customer    text,
  related_booking     text,
  related_invoice     text,
  attachments         jsonb NOT NULL DEFAULT '[]',
  client_email_id     uuid NOT NULL,
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (created_by, client_email_id)
);
CREATE INDEX ix_email_messages_status ON email_messages (status, next_retry_at);
CREATE INDEX ix_email_messages_customer ON email_messages (related_customer);
CREATE INDEX ix_email_messages_booking ON email_messages (related_booking);
CREATE INDEX ix_email_messages_invoice ON email_messages (related_invoice);

CREATE TABLE email_logs (
  id         bigserial PRIMARY KEY,
  message_id uuid NOT NULL REFERENCES email_messages(id) ON DELETE CASCADE,
  level      text NOT NULL DEFAULT 'info',
  event      text NOT NULL,
  detail     text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_email_logs_message ON email_logs (message_id);

CREATE TABLE email_templates (
  id         uuid PRIMARY KEY,
  name       text NOT NULL,
  category   text NOT NULL,
  subject    text NOT NULL,
  body_html  text NOT NULL,
  is_enabled boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE email_inbox (
  seq               bigserial PRIMARY KEY,
  account_id        uuid NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  provider_id       text NOT NULL,
  thread_id         text,
  from_name         text,
  from_email        text,
  to_emails         text,
  subject           text,
  snippet           text,
  body_text         text,
  attachments       jsonb NOT NULL DEFAULT '[]',
  received_at       timestamptz NOT NULL,
  is_read           boolean NOT NULL DEFAULT false,
  UNIQUE (account_id, provider_id)
);
CREATE INDEX ix_email_inbox_account ON email_inbox (account_id, received_at DESC);
