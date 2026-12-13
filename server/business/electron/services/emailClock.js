// One place for "what time is it" in the email engine, so tests can move the clock. Production always uses the real time.
let override = null;
const now = () => (override == null ? Date.now() : override);
const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
function _set(ms) { override = ms; }
module.exports = { now, sqlTime, _set };
