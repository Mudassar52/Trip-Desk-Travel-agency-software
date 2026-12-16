For automatic mail encryption, preserve the original JWT_SECRET and database salt or the private email key file. See MAIL-UPDATE.md.

# Automatic cloud backup

The server runs the schedule independently of the desktop. It is off until configured. No API keys or cloud credentials ship with the source. Retain your existing backups until you verify a restore.

## Server setup

1. Install pg_dump and pg_restore on the server PATH. Use the PostgreSQL server's major version or a compatible newer client. Provide temporary disk space for the dump, document copies and encrypted archive. Keep AGENCY_DATA pointed at your dedicated agency files directory. Use a persistent disk for ongoing access to those files.
2. Create a private backup bucket distinct from the document bucket on the same S3-compatible service. Allow the existing server S3 identity to read and write objects under the chosen backup prefix and detect missing objects (including the appropriate ListBucket permission). Keep the bucket private. Configure versioning, retention and access separately. The application does not delete older archives.
3. Keep the existing S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and, where applicable, S3_ENDPOINT and S3_FORCE_PATH_STYLE. Set these additional server environment variables.

| Variable | Value |
|---|---|
| CLOUD_BACKUP_BUCKET | Separate backup bucket name |
| CLOUD_BACKUP_KEY | A new secret generated once with openssl rand -base64 32 |
| CLOUD_BACKUP_PREFIX | Unique short identifier per office and environment, for example trip-desk-prod |
| CLOUD_BACKUP_HOUR_UTC | 21 for 2 AM Pakistan time |
| CLOUD_BACKUP_ENABLED | true |

Keep the backup key and the original EMAIL_ENCRYPTION_KEY separately in secure recovery storage. Losing the backup key makes its backups unreadable. Do not put these values in desktop files. Retain earlier keys when rotating.

4. Deploy the updated server. It checks the latest due day shortly after startup and every 15 minutes. It catches up once after downtime. The server must be running for scheduled backups. The owner can open Backup / Restore to see the latest verification or choose Back up to cloud now. A manual copy does not replace the scheduled archive. Check the daily marker in cloud storage as well. Configure external monitoring for missed days and ensure the host stays awake.
5. The verified PostgreSQL dump, local agency files and active document versions are encrypted together with AES-256-GCM. The server downloads the uploaded archive and compares SHA-256 hashes before writing a daily marker. Each archive uses one PUT, limited to 5 GiB or the provider's lower limit. Cloud traffic and storage can incur charges. Use a quiet time since database and file reads are sequential. If a file changes or disappears during the backup, check the status and rerun. No external mailboxes, deployment environment variables or unlinked objects are included.

## Recovery drill on a separate machine

1. Download the chosen .td archive from the archives folder. Compare its SHA-256 with the daily JSON marker if available. Set CLOUD_BACKUP_KEY in the recovery process environment.
2. Run npm ci in the matching server folder, then run the following with a destination that does not already exist.

```sh
node scripts/decrypt-backup.js office.td restored.zip
unzip -t restored.zip
unzip restored.zip -d restored
createdb tripdesk_recovery
pg_restore --no-owner --exit-on-error --dbname=tripdesk_recovery restored/database.dump
```

3. Use an isolated staging database, storage and server. Restore agency-files under the original AGENCY_DATA path on that host. Restore the contents of documents into the staging document bucket with the original relative keys. Keep the original application encryption key. Disable outgoing mail jobs and scheduled backup in staging.
4. Check known customers, balances, passport attachments and messages before planning any production recovery. This procedure does not replace the live database.
