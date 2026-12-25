/* Boot: validate config -> connect -> migrate -> listen. Needs `npm install`; not run in the development sandbox. */
const path = require('path');
const { loadConfig } = require('./src/config/env');

async function main() {
  const config = loadConfig();
  const express = require('express');
  const { Pool } = require('pg');
  const bcrypt = require('bcryptjs');
  const { migrate } = require('./src/database/migrate');
  const { createPgStore } = require('./src/database/pgStore');
  const { createAuthService } = require('./src/services/authService');
  const { createApp } = require('./src/app');
  const { createStaffService } = require('./src/services/staffService');
  const { createPgActivityStore } = require('./src/activity/pgActivityStore');
  const { createPgAttendanceStore } = require('./src/attendance/pgAttendanceStore');
  const { createAttendanceService } = require('./src/attendance/attendanceService');
  const { createPgChatStore } = require('./src/chat/pgChatStore');
  const { createChatService } = require('./src/chat/chatService');
  const { createGateway } = require('./src/chat/gateway');
  const { createPgDocumentStore } = require('./src/documents/pgDocumentStore');
  const { createDocumentService } = require('./src/documents/documentService');
  const { createFileStorage } = require('./src/documents/fileStorage');
  const { s3FromConfig } = require('./src/documents/s3Storage');
  const { createPgEmailStore } = require('./src/email/pgEmailStore');
  const { createEmailService } = require('./src/email/emailService');
  const { createProviders } = require('./src/email/providers');
  const { createSecretBox } = require('./src/email/secretBox');
  const { createActivityService } = require('./src/activity/activityService');

  const pool = new Pool({ ...require('./src/config/env').databaseOptions(config.databaseUrl, config.databaseSsl), max: 10 });
  const client = await pool.connect();
  const { guardMigrations } = require('./src/database/backup');
  try { await guardMigrations({ client, dir: path.join(__dirname, 'migrations'), url: config.databaseUrl, backupDir: config.backupDir, enabled: config.backupBeforeMigrate, allowWithoutBackup: config.allowMigrateWithoutBackup, log: console.log }); const r = await migrate({ client, dir: path.join(__dirname, 'migrations'), log: console.log }); console.log(`migrations: ${r.applied.length} applied, ${r.total} total`); } finally { client.release(); }

  try { config.email.encryptionKey = await require("./src/email/serverKey").ensureServerKey(pool); }
  catch (err) { delete process.env.EMAIL_ENCRYPTION_KEY; config.email.encryptionKey = null; console.error("Email and Gemini credentials locked. Check EMAIL_ENCRYPTION_KEY or EMAIL_KEY_FILE.", err.message); }
  const store = createPgStore(pool);
  const auth = createAuthService({ store, legacyVerify: (plain, hash) => bcrypt.compare(plain, hash), config: { jwtSecret: config.jwtSecret, accessTtlSec: config.accessTtlSec, refreshTtlSec: config.refreshTtlSec, maxFailed: config.maxFailedLogins, lockMinutes: config.lockMinutes } });
  const staff = createStaffService({ store, auth });
  const activityStore = createPgActivityStore(pool);
  const bus = { publish: () => {}, online: () => [] };          // filled in once the socket server exists (the services are built first)
  const activity = createActivityService({ store: activityStore, users: store, auth, publish: (u, m) => bus.publish(u, m) });
  const chatStore = createPgChatStore(pool);
  const storage = config.s3 ? s3FromConfig(config.s3) : createFileStorage(config.localUploadDir);
  if (!config.s3) console.warn(`[documents] S3_BUCKET not set - using local folder ${config.localUploadDir}. Fine for development, NOT for production.`);
  const documentStore = createPgDocumentStore(pool);
  const documents = createDocumentService({ store: documentStore, storage, users: store, auth, chatConversation: (id) => chatStore.getConversation(id) });
  let smtpSend = null; let smtpVerify = null;
  if (config.email.smtpEnabled) { const smtp = require('./src/email/smtpTransport').createSmtp({ nodemailer: require('nodemailer') }); smtpSend = smtp.send; smtpVerify = smtp.verify; }
  const providers = createProviders({ google: config.email.google, microsoft: config.email.microsoft, smtpSend, smtpVerify });
  const email = createEmailService({ store: createPgEmailStore(pool), providers, box: config.email.encryptionKey ? createSecretBox(config.email.encryptionKey) : null, users: store, auth, documents });
  const chat = createChatService({ store: chatStore, users: store, auth, documents: documentStore, clearAlerts: (uid, convId) => activity.clearAbout(uid, 'chat_message', 'chat', convId), publish: (u, m) => bus.publish(u, m), online: () => bus.online() });
  const tasks = require('./src/tasks/taskService').createTaskService({ store: require('./src/tasks/taskStores').createPgTaskStore(pool), users: store, auth, notify: (ids, n) => activity.notify(ids, n) });
  const attendance = createAttendanceService({ store: createPgAttendanceStore(pool), users: store, activityStore, auth });
  attendance.register = require("./src/attendance/register").createRegister({pool, attendance, auth});
  const cloud = require('./src/database/cloudBackup').createCloudBackup({config,pool,storage,root:require('./business/platform').root});
  const agency = require("./business").create({...config,cloud});
  cloud.start();
  const app = createApp({ express, auth, store, config, agency, staff, activity, attendance, tasks, chat, documents, email, onError: (e) => console.error('[error]', e && e.stack ? e.stack : e) });
  const server = app.listen(config.port, () => console.log(`server listening on ${config.port}`));
  const { Server } = require('socket.io');
  const io = new Server(server, { serveClient: false, cors: { origin: false }, pingInterval: 25000, pingTimeout: 20000 });
  const gateway = createGateway({ io, auth, store, memberIdsOf: async (uid, cid) => { const c = /^[0-9a-f-]{36}$/i.test(cid) ? await chatStore.getConversation(cid.toLowerCase()) : null; return c && c.members.some((m) => m.userId === uid) ? c.members.map((m) => m.userId) : null; } });
  setInterval(() => email.processQueue().catch((e) => console.error('[email queue]', e && e.message)), 60000).unref();      // retries + settles interrupted sends
  bus.publish = gateway.publish; bus.online = gateway.onlineUserIds;
  const stop = () => { console.log('shutting down'); server.close(() => pool.end().then(() => process.exit(0))); setTimeout(() => process.exit(1), 10000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
main().catch((e) => { console.error(e.message); process.exit(1); });