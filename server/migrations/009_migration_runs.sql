-- 009: a permanent log of every migration check (record counts, financial totals, references) run against the central database.
CREATE TABLE migration_runs (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  label     text,
  passed    boolean NOT NULL,
  summary   text NOT NULL,
  report    jsonb NOT NULL
);
