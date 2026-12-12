# Travel ERP — central server (single agency)

Phase 2 core (staff login, devices, sessions, roles/permissions, tamper-evident audit log) and the sync endpoints (Phase 4b). Chat, email and documents are later phases.

## Layout
```
server/
  server.js                    boot: config -> PostgreSQL -> migrations -> Express
  migrations/001_*.sql         forward-only SQL (checksummed; never edit an applied file)
  scripts/create-owner.js      one-time: roles + the single Owner (no default account exists)
  scripts/smoke.js             end-to-end check of a RUNNING server
  src/config/env.js            validates the environment; production refuses weak/missing secrets
  src/security/                password (scrypt), tokens (HS256 JWT + refresh), rate limit, audit chain, roles
  src/services/authService.js  login, lockout, devices, sessions, refresh rotation, revoke, password change/reset
  src/http/dispatch.js         ALL request handling (framework-free, fully tested)
  src/app.js                   thin Express adapter around dispatch
  src/database/                memoryStore (tests), pgStore (PostgreSQL), migrate
  src/sync/                    syncCore (the rules), syncPolicy (who may read/write what), syncService, memory + PostgreSQL stores
  migrations/002_sync.sql      sync_rows, sync_changes (append-only feed), sync_ops (idempotency)
  src/tests/                   all tests (Node built-ins only; they need no database)
```

## Run the tests
```
cd server
npm install
npm test                                   # no database needed
PG_TEST_URL=postgres://user:pass@localhost:5432/travel_erp_test npm test   # ALSO runs the store contract against real PostgreSQL
```
`PG_TEST_URL` must point at a throw-away database. Each test creates and uses its own schema.

## First run (local)
```
cp .env.example .env        # set DATABASE_URL and JWT_SECRET
OWNER_USERNAME=ali OWNER_FULL_NAME="Ali Raza" OWNER_PASSWORD='...' npm run create-owner
npm start
BASE_URL=http://localhost:3000 SMOKE_USER=ali SMOKE_PASSWORD='...' npm run smoke
```

## Deploy on Render
1. Push the repository. In Render: New → Blueprint → select `render.yaml` (review the plan names first).
2. The blueprint creates a paid web service (`rootDir: server`) and a managed PostgreSQL, wires `DATABASE_URL`, and generates `JWT_SECRET`.
3. Open the service Shell and run `create-owner` once (see above), then run the smoke test against the public URL.
Do **not** use Render's free web service or free Postgres for business data (see `docs/upgrade-v2/PHASE1_AUDIT_AND_ARCHITECTURE.md`, section 3).

## Security facts worth knowing
- No default user, no default password. The server will not start in production with a missing/short/placeholder `JWT_SECRET`.
- Access token 15 min; the session is checked in the database on every request, so revoking a device/user/session works immediately.
- Permissions are always read from the database, never from the token or the client.
- A refresh token works once; presenting it a second time revokes the whole session (theft detection).
- `audit_log` rejects UPDATE/DELETE/TRUNCATE in PostgreSQL and is hash-chained; passwords and tokens are never written to it.

## Sync endpoints (all need `Authorization: Bearer <access token>`)
| Endpoint | Body | Answer |
|---|---|---|
| `POST /api/sync/push` | `{ ops: [...] }` (1-500 operations) | `{ results: [{ op_id, status: applied / duplicate / conflict / rejected, rev, ... }] }` — the whole batch commits or none of it |
| `POST /api/sync/pull` | `{ since, limit?, tables? }` | `{ changes, seq, hasMore, visible }` — only tables the person may read, cost/profit/supplier columns removed unless they have the capability; `tables` = catch-up history of just those tables |
The origin of every change is the device of the verified session. A device or user revoked by the Owner is refused on its very next call.

## Activity, notifications and attendance (Phase 6 / section 20)
| Endpoint | Purpose |
|---|---|
| `POST /api/activity` `{events}` | staff record their own work (1-200 events, idempotent by event id) |
| `POST /api/activity/list`, `/summary` | own activity; everyone's needs capability `view_staff_monitoring` |
| `POST /api/activity/prune` `{olderThanDays}` | retention, Owner only, at least 30 days |
| `POST /api/notifications/list`, `/read`; `GET /api/notifications/unread-count` | a person's own notifications |
| `POST /api/attendance/events`, `/segments`, `/heartbeat` | login/logout/break events, active/idle/break/locked periods, live beat |
| `GET /api/attendance/live`, `POST /api/attendance/report` | monitor board and daily reports (monitoring right; staff see only their own report) |
| `GET|POST /api/attendance/settings` | working hours, grace, idle threshold (POST needs `manage_attendance`) |
Tests against a real database: `PG_TEST_URL=postgres://user:pass@localhost:5432/throwaway_db npm test`.

## Team chat (Phase 7)
Endpoints and socket events: see docs/upgrade-v2/PHASE7_TEAM_CHAT_REPORT.md. Check a running server end to end:
BASE_URL=http://127.0.0.1:3000 SMOKE_USER=<owner> SMOKE_PASSWORD=... node scripts/smoke-team.js

## Documents (Phase 9)
See docs/upgrade-v2/PHASE9_DOCUMENTS_REPORT.md. Production needs S3_* settings (private bucket).

## Email (Phase 8)
See docs/upgrade-v2/PHASE8_EMAIL_REPORT.md (setup, scopes, limits). Needs EMAIL_ENCRYPTION_KEY and GOOGLE_* / MS_* settings.

## Migration checks and backups (Phase 3)
See docs/upgrade-v2/PHASE3_MIGRATION_REPORT.md and BACKUP_AND_RECOVERY.md. `node scripts/backup-db.js`, `node scripts/verify-migration.js audit.json`.
