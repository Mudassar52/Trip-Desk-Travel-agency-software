const automation = require('./emailAutomationService');
const queue = require('./emailQueueService');
const inbox = require('./emailInboxService');
const INBOX_EVERY_MS = 5 * 60000;
let lastInbox = 0;

/**
 * Background scheduler (main process only). The timer only WAKES the engine; all state lives in SQLite, so a missed tick (app closed,
 * Windows asleep) is harmless: the next tick picks up everything still due. Runs never overlap and never block the window.
 */
let timer = null; let running = false;
const status = { lastRun: null, lastResult: null, lastError: null };

async function runOnce() {
  if (running) return { skipped: 'already running' };
  running = true;
  try {
    const scan = await automation.scan();
    const q = await queue.tick();
    let inboxResult = null;
    if (Date.now() - lastInbox >= INBOX_EVERY_MS) { lastInbox = Date.now(); inboxResult = await inbox.sync(); }   // optional: does nothing unless the Inbox is switched on
    status.lastRun = new Date().toISOString(); status.lastResult = { scan, queue: q, inbox: inboxResult }; status.lastError = null;
    return status.lastResult;
  } catch (e) { status.lastError = e.message; status.lastRun = new Date().toISOString(); return { error: e.message }; }
  finally { running = false; }
}
function start({ intervalMs = 60000, firstDelayMs = 20000 } = {}) {
  if (timer) return;
  automation.recoverEvents();
  setTimeout(runOnce, firstDelayMs).unref();
  timer = setInterval(runOnce, intervalMs); timer.unref();
}
function stop() { if (timer) { clearInterval(timer); timer = null; } }
const getStatus = () => ({ ...status, running, active: !!timer, queue: queue.stats() });

module.exports = { start, stop, runOnce, getStatus };
