# Trip Desk server update

Use the existing Render service with its current PostgreSQL database, storage and secrets. Confirm a restorable backup before deployment. Test on a staging copy first. Keep the migration backup guard enabled.

The separate backend ZIP has package.json and server.js at its root. If your repository uses server/ as its Render root, put these files inside server/. The full source ZIP already includes the same server.

1. Use Node 24. Set the build command to `npm ci` and the start command to `npm start`.
2. Check the startup log for 18 total migrations and a listening server. Migration 018 adds the profile, chat and staff removal columns. Keep the original migration files unchanged.
3. Install the matching desktop build for all users. Keep your existing owner account. New quotations require an inquiry.
4. Sign in and check My Profile, save the team name and reopen the page. A generic 404 on /api/chat/profile indicates an outdated or misrouted API. Check the deployed revision and the address in electron/server-config.json.
5. On staging, use the Owner account to remove a test employee. Check that the employee disappears from Office Staff and loses access. Historical records and the username remain reserved.
6. Create a quotation from an inquiry. Saving reuses its linked customer or creates one when there is no link. Canceling the form creates no customer. A failed save rolls back the new customer link.
