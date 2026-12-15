# Trip Desk • Gemini travel tools

1. Deploy this server following DEPLOY.md. Update the desktop from the matching source. There is no new migration. Keep the existing EMAIL_ENCRYPTION_KEY unchanged to preserve access to saved credentials. See MAIL-UPDATE.md for automatic key setup and recovery.
2. Open Email Settings → Gemini AI. If a Gemini key is already saved, leave the key field empty. Choose a model that accepts text, images, PDFs and structured JSON. Turn on “Optional Gemini document scanners” and press Save Settings. The email switch is independent. Test Gemini Connection checks text generation. Test the scanner separately with an authorized sample.
3. Customers or Travellers → Offline Passport Scanner reads a single page locally. Scanned Passport Copy → Choose file also saves a copy on the office server. Verify all details before saving.
4. For a second reading, explicitly send an authorized page to Gemini and apply selected suggestions. No automatic fallback. Manual MRZ entry cannot supply the issue date.
