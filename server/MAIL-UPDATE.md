# Trip Desk mailbox update

Use Node 24 and keep the existing database, server environment and backups. Deploy the server first with npm ci and npm start. Update the desktop from the matching source (npm ci and npm run build:win on Windows). No SQL migration is required.

## Key recovery

Keep any existing EMAIL_ENCRYPTION_KEY unchanged. On a new configuration with no encrypted data and no explicit key or key file, the server derives a separate AES key using HKDF, the existing JWT_SECRET and a random database salt. Keep this secret stable and back it up separately from the database. If it changes, restore the original before opening saved credentials. A separate EMAIL_ENCRYPTION_KEY is preferable for independent rotation. For a fresh installation only, generate one privately with Node's crypto.randomBytes(32).toString('base64') and set it before the first save.

EMAIL_KEY_FILE selects an owner-only file on persistent storage. For local development without a JWT secret, the default file is ~/.trip-desk/email.key. Keep a private copy outside the database backup. Never include credentials or the key file in source archives. If existing encrypted data cannot be read, credential saves stay locked. Restore the original key source and restart.

## Using mail and AI

1. Go to Email Settings → Gemini AI. Enter the Gemini API key, turn on Optional Gemini document scanners, save and test the connection. The email generation switch is independent. Use a model accessible to your account.
2. Go to Sending Account → Add account. Select the provider, enter the sender email and mailbox or app password. For Hostinger use the full mailbox address and mailbox password. Expand Mail servers to verify SMTP and IMAP. Select Receive mail in Inbox and save. Use Test Connection, then Inbox → Check inbox now. Repeat for each address.
3. Select a mailbox in Inbox. Choose From in Compose. The first mailbox remains the default for automated mail unless another is marked as default. Accounts from the retired central sending tab remain in their original tables. Re-add those addresses here to use the new inbox. Previously disabled inboxes stay disabled until enabled.
4. SMTP and IMAP require permitted server ports and provider authentication. Microsoft accounts that require OAuth cannot use the password preset. Gmail API requires a refresh token with Gmail permissions. Google Script uses a separate Gmail app password for incoming mail. No chat or email is sent by setup alone.
5. Enabled mailboxes sync every five minutes while the backend runs. Manual refresh is available. If the full automation scheduler is off, AGENCY_INBOX_SYNC=false disables the independent background poller.
