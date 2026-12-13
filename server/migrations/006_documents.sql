-- 006: document metadata. The file bytes live in durable object storage (never in this database and never on Render's temporary disk);
-- storage_key is a random server-made key, never a name the user supplied.
-- Duplicate prevention: the same client_doc_id from the same person is the same upload (a retry), and the same bytes (sha256) attached to the
-- same record twice is one document. Versions: a new upload that "replaces" a document gets the next version number in the same group.
CREATE SEQUENCE doc_rev;
CREATE TABLE documents (
  id            uuid PRIMARY KEY,
  group_id      uuid NOT NULL,
  version       integer NOT NULL DEFAULT 1,
  client_doc_id uuid NOT NULL,
  uploaded_by   uuid NOT NULL,
  name          text NOT NULL,
  mime          text NOT NULL,
  size          bigint NOT NULL CHECK (size > 0),
  sha256        text NOT NULL,
  storage_key   text NOT NULL UNIQUE,
  module        text NOT NULL,
  record_ref    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  deleted_at    timestamptz,
  deleted_by    uuid,
  rev_seq       bigint NOT NULL DEFAULT nextval('doc_rev'),
  UNIQUE (uploaded_by, client_doc_id),
  UNIQUE (group_id, version)
);
CREATE UNIQUE INDEX ux_documents_content ON documents (module, record_ref, sha256) WHERE deleted_at IS NULL;
CREATE INDEX ix_documents_record ON documents (module, record_ref);
CREATE INDEX ix_documents_rev ON documents (rev_seq);
