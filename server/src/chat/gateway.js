/**
 * Real-time channel (Socket.IO). It only PUSHES: sending, editing, reading etc. all go through the REST API (idempotent, rate limited,
 * permission checked). A socket can therefore never do anything a normal request could not - and if the socket is down, the database and
 * `POST /api/chat/sync` are the truth, so nothing is lost.
 *  - every connection must present a valid access token; the person is taken from it
 *  - each person joins their own room `user:<id>`; the service pushes to it
 *  - "typing" is the only thing sent over the socket, and only to members of that conversation
 *  - every `authCheckMs` the session, user and device are re-checked: a revoked device is disconnected within that time
 * Single server instance (one Render web service): presence lives in memory. More than one instance would need the Socket.IO Redis adapter.
 */
function createGateway({ io, auth, store, memberIdsOf, authCheckMs = 30000, typingPerSecond = 5 }) {
  const conns = new Map();                         // userId -> Set(socket)
  const sockets = new Set();
  const publish = (userId, msg) => { io.to(`user:${userId}`).emit(msg.kind, msg); };
  const onlineUserIds = () => [...conns.keys()];

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth && socket.handshake.auth.token; if (typeof token !== 'string' || !token) return next(new Error('unauthorized'));
      const p = await auth.authenticate(token); if (p.mustChangePassword) return next(new Error('unauthorized'));
      socket.data.principal = p; next();
    } catch (_) { next(new Error('unauthorized')); }
  });

  io.on('connection', (socket) => {
    const p = socket.data.principal; sockets.add(socket); socket.join(`user:${p.userId}`);
    const first = !conns.has(p.userId); if (first) conns.set(p.userId, new Set()); conns.get(p.userId).add(socket);
    if (first) io.emit('chat.presence', { kind: 'chat.presence', userId: p.userId, online: true });
    let tokens = typingPerSecond; const refill = setInterval(() => { tokens = typingPerSecond; }, 1000); refill.unref();
    socket.on('typing', async (data) => {
      try {
        if (tokens <= 0) return; tokens -= 1; const d = data && typeof data === 'object' ? data : {};
        const members = await memberIdsOf(p.userId, String(d.conversationId || '')); if (!members) return;            // not a member: silently ignored
        for (const id of members) if (id !== p.userId) io.to(`user:${id}`).emit('chat.typing', { kind: 'chat.typing', conversationId: d.conversationId, userId: p.userId, typing: d.typing !== false });
      } catch (_) { /* typing is a nicety; never crash the socket */ }
    });
    socket.on('disconnect', () => {
      clearInterval(refill); sockets.delete(socket); const set = conns.get(p.userId); if (!set) return; set.delete(socket);
      if (!set.size) { conns.delete(p.userId); io.emit('chat.presence', { kind: 'chat.presence', userId: p.userId, online: false }); }
    });
  });

  /** Disconnect anyone whose session, account or device was revoked. Runs on a timer; tests call it directly. */
  async function checkNow() {
    for (const s of [...sockets]) {
      const p = s.data.principal; let ok = false;
      try { const sess = await store.getSession(p.sessionId); const [u, dv] = await Promise.all([store.getUserById(p.userId), store.getDevice(p.deviceId)]); ok = !!(sess && !sess.revokedAt && u && u.isActive && !(dv && dv.revokedAt)); } catch (_) { ok = true; }   // a database hiccup must not kick everyone
      if (!ok) { s.emit('auth.revoked', { kind: 'auth.revoked' }); s.disconnect(true); }
    }
  }
  const timer = setInterval(checkNow, authCheckMs); timer.unref();
  return { publish, onlineUserIds, isOnline: (id) => conns.has(id), checkNow, close: () => { clearInterval(timer); io.close(); } };
}
module.exports = { createGateway };
