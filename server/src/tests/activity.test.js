const fs = require('fs'); const path = require('path');
const { createMemoryStore } = require('../database/memoryStore');
const { createMemoryActivityStore } = require('../activity/memoryActivityStore');
const { createActivityService } = require('../activity/activityService');
const { createAuthService } = require('../services/authService');
const { createDispatcher } = require('../http/dispatch');
const { seedRoles } = require('../services/bootstrap');
const { hashPassword } = require('../security/password');
const { redact } = require('../activity/activityCore');

const FAST = { N: 1024, r: 8, p: 1 };
const dev = (n) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const id = (n) => `cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;

describe('staff activity and notifications', () => {
  let T; let store; let astore; let auth; let svc; let d; let pushed; let owner; let manager; let officer; let officer2;
  const ev = (n, o = {}) => ({ id: id(n), action: 'booking.created', module: 'bookings', recordRef: `BK-${n}`, newValue: { n }, origin: 'online', success: true, occurredAt: new Date(T - 60000).toISOString(), ...o });
  const call = (token, method, p, body) => d.dispatch({ method, path: p, body, headers: { authorization: `Bearer ${token}`, 'x-forwarded-proto': 'https' }, ip: '1.1.1.1' });
  const login = async (u, n) => (await auth.login({ username: u, password: 'Correct-Pass-1', device: { id: dev(n) } })).accessToken;
  let tOwner; let tManager; let tOfficer; let tOfficer2;

  beforeEach(async () => {
    T = Date.parse('2026-12-03T09:00:00Z'); pushed = [];
    store = createMemoryStore(); astore = createMemoryActivityStore({ now: () => T });
    auth = createAuthService({ store, now: () => T, config: { jwtSecret: 'act'.repeat(12), hashParams: FAST } });
    svc = createActivityService({ store: astore, users: store, auth, now: () => T, publish: (u, m) => pushed.push([u, m]) });
    d = createDispatcher({ auth, store, config: { requireHttps: true }, activity: svc, now: () => T });
    const roles = await seedRoles(store);
    const mk = (u, r) => store.createUser({ username: u, fullName: u[0].toUpperCase() + u.slice(1), roleId: roles[r], passwordHash: hashPassword('Correct-Pass-1', FAST) });
    await mk('owner', 'Owner'); await mk('manager', 'Manager'); await mk('officer', 'Booking Officer'); await mk('officer2', 'Booking Officer');
    tOwner = await login('owner', 1); tManager = await login('manager', 2); tOfficer = await login('officer', 3); tOfficer2 = await login('officer2', 4);
    owner = await auth.authenticate(tOwner); manager = await auth.authenticate(tManager); officer = await auth.authenticate(tOfficer); officer2 = await auth.authenticate(tOfficer2);
  });

  it('captures sign-ins and business changes without form contents or page reads', async () => {
    const agency=async(_,b)=>b.channel==='payments:void'?{ok:false,error:'Declined'}:{ok:true,data:{id:21}}
    d=createDispatcher({auth,store,config:{requireHttps:true},agency,activity:svc,now:()=>T})
    const r=await call(null,'POST','/api/auth/login',{username:'officer',password:'Correct-Pass-1',device:{id:dev(3)}})
    expect(r.status).toBe(200)
    for (const channel of ['bookings:create','bookings:list','payments:void','desktop:session']){
      await call(tOfficer,'POST','/api/agency',{channel,args:[{password:'hidden-input',customer:'sensitive-name'}]})
    }
    const events=(await call(tOwner,'POST','/api/activity/list',{})).body.events
    expect(events.map(e=>e.action)).toEqual(['payments.void','bookings.create','session.login'])
    expect(events[0].success).toBe(false)
    expect(events[1]).toMatchObject({userId:officer.userId,recordRef:'21',success:true})
    expect(JSON.stringify(events)).not.toMatch(/hidden-input|sensitive-name|Correct-Pass/)
    const own=await call(tOfficer,'POST','/api/activity/summary',{userId:officer.userId})
    expect(own.body.total).toBe(3)
    expect((await call(tOfficer,'POST','/api/activity/summary',{userId:officer2.userId})).status).toBe(403)
  })

  it('does not signal a failed booking when event storage fails',async()=>{
    const errors=[]
    d=createDispatcher({auth,store,config:{requireHttps:true},agency:async()=>({ok:true,data:{id:9}}),activity:{record:async()=>{throw Error('offline')}},onError:e=>errors.push(e),now:()=>T})
    const r=await call(tOfficer,'POST','/api/agency',{channel:'bookings:create'})
    expect(r.body).toEqual({ok:true,data:{id:9}})
    expect(errors).toHaveLength(1)
  })

  it('excludes historical chat alerts from the bell without hiding business alerts', async()=>{
    for(const type of ['chat_report','chat_message','booking_new'])await svc.notify([owner.userId],{type,title:'Test'})
    expect((await svc.listNotifications(owner)).notifications.map(n=>n.type)).toEqual(['booking_new'])
    expect((await svc.unreadCount(owner)).unread).toBe(1)
  })
  it('a staff member records their own work; name and device come from the session, never from what the client claims', async () => {
    const r = await call(tOfficer, 'POST', '/api/activity', { events: [{ ...ev(1), userId: owner.userId, userName: 'The Owner', deviceId: dev(9) }] });
    expect(r.status).toBe(200); expect(r.body.recorded).toBe(1);
    const [e] = (await astore.listEvents({})).events;
    expect(e.userId).toBe(officer.userId); expect(e.userName).toBe('Officer'); expect(e.deviceId).toBe(dev(3));
  });

  it('the same event sent twice (a retry after a dropped connection) is stored once', async () => {
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(1)] });
    const again = await call(tOfficer, 'POST', '/api/activity', { events: [ev(1), ev(1), ev(2)] });
    expect(again.body.results.filter((x) => x.status === 'duplicate').map((x) => x.id)).toEqual([id(1), id(1)].slice(0, 2));
    expect(again.body.recorded).toBe(1);
    expect((await astore.summary({})).total).toBe(2);
  });

  it('bad events are rejected one by one without losing the good ones; limits are enforced', async () => {
    const r = await call(tOfficer, 'POST', '/api/activity', { events: [ev(1), { ...ev(2), id: 'nope' }, { ...ev(3), origin: 'sideways' }, { ...ev(4), occurredAt: new Date(T + 3600e3).toISOString() }, { ...ev(5), occurredAt: new Date(T - 200 * 86400e3).toISOString() }, { ...ev(6), action: 'drop table' }] });
    expect(r.body.recorded).toBe(1); expect(r.body.results.filter((x) => x.status === 'rejected')).toHaveLength(5);
    expect((await call(tOfficer, 'POST', '/api/activity', { events: [] })).status).toBe(400);
    expect((await call(tOfficer, 'POST', '/api/activity', { events: Array.from({ length: 201 }, (_, i) => ev(i + 1)) })).status).toBe(400);
    expect((await call(tOfficer, 'POST', '/api/activity', {})).status).toBe(400);
  });

  it('an event made offline keeps its original time and offline mark', async () => {
    const old = new Date(T - 5 * 86400e3).toISOString();
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(1, { origin: 'offline', occurredAt: old })] });
    const [e] = (await astore.listEvents({})).events; expect(e.occurredAt).toBe(old); expect(e.origin).toBe('offline'); expect(e.recordedAt).toBe(new Date(T).toISOString());
  });

  it('passwords, tokens and secrets inside the old/new values are never stored', async () => {
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(1, { action: 'user.updated', module: 'staff', prevValue: { name: 'a', password: 'P@ss', nested: { refreshToken: 'qa-refresh-token-value', ok: 1 } }, newValue: { apiKey: 'qa-api-key-value', fine: 'yes' } })] });
    const [e] = (await astore.listEvents({})).events; const text = JSON.stringify(e);
    expect(text).not.toMatch(/P@ss|qa-refresh-token-value|qa-api-key-value/);
    expect(e.prevValue.nested.refreshToken).toBe('[redacted]');
    expect(e.newValue.apiKey).toBe('[redacted]');
    expect(e.prevValue.password).toBe('[redacted]'); expect(e.prevValue.nested.ok).toBe(1); expect(e.newValue.fine).toBe('yes');
    expect(JSON.stringify(redact({ a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } }))).toContain('[deep]');
  });

  it('staff see only their own activity; the Owner and Manager see everyone and can filter by person', async () => {
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(1)] }); await call(tOfficer2, 'POST', '/api/activity', { events: [ev(2)] });
    const mine = await call(tOfficer, 'POST', '/api/activity/list', {}); expect(mine.body.events.map((e) => e.recordRef)).toEqual(['BK-1']);
    expect((await call(tOfficer, 'POST', '/api/activity/list', { userId: officer2.userId })).status).toBe(403);
    expect((await call(tOfficer, 'POST', '/api/activity/summary', {})).status).toBe(403);
    expect((await call(tManager, 'POST', '/api/activity/list', {})).body.events).toHaveLength(2);
    expect((await call(tOwner, 'POST', '/api/activity/list', { userId: officer2.userId })).body.events.map((e) => e.recordRef)).toEqual(['BK-2']);
    const sum = await call(tOwner, 'POST', '/api/activity/summary', {}); expect(sum.body.total).toBe(2); expect(sum.body.byUser).toHaveLength(2);
  });

  it('who looked at staff activity is itself audited', async () => {
    await call(tManager, 'POST', '/api/activity/list', {}); await call(tOwner, 'POST', '/api/activity/summary', {});
    const actions = (await store.listAudit()).map((a) => a.action);
    expect(actions).toContain('activity.viewed'); expect(actions).toContain('activity.summary_viewed');
  });

  it('input filters are validated', async () => {
    expect((await call(tOwner, 'POST', '/api/activity/list', { from: 'yesterday-ish' })).status).toBe(400);
    expect((await call(tOwner, 'POST', '/api/activity/list', { module: 'x'.repeat(100) })).status).toBe(400);
  });

  it('important actions notify the people who may monitor staff - not the person who did it - and a retry does not notify twice', async () => {
    const pay = ev(1, { action: 'payment.received', module: 'payments', recordRef: 'PAY-7' });
    await call(tOfficer, 'POST', '/api/activity', { events: [pay] }); await call(tOfficer, 'POST', '/api/activity', { events: [pay] });
    const own = await call(tOwner, 'POST', '/api/notifications/list', {}); expect(own.body.notifications).toHaveLength(1);
    expect(own.body.notifications[0]).toMatchObject({ type: 'customer_payment', ref: { module: 'payments', id: 'PAY-7' } }); expect(own.body.notifications[0].body).toContain('Officer');
    expect((await call(tManager, 'POST', '/api/notifications/list', {})).body.notifications).toHaveLength(1);
    expect((await call(tOfficer, 'POST', '/api/notifications/list', {})).body.notifications).toHaveLength(0);
    expect((await call(tOfficer2, 'GET', '/api/notifications/unread-count')).body.unread).toBe(0);
    expect(pushed.map(([u]) => u).sort()).toEqual([owner.userId, manager.userId].sort());      // real-time hook was called once per recipient
  });

  it('failed actions and ordinary actions raise no alert; a failed sync does', async () => {
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(1, { action: 'payment.received', module: 'payments', success: false }), ev(2, { action: 'customer.updated', module: 'customers' })] });
    expect((await call(tOwner, 'GET', '/api/notifications/unread-count')).body.unread).toBe(0);
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(3, { action: 'sync.failed', module: 'sync', recordRef: null })] });
    expect((await call(tOwner, 'POST', '/api/notifications/list', {})).body.notifications[0].type).toBe('sync_failure');
  });

  it('notifications: unread count, mark one read, mark all read; nobody can touch another person\'s', async () => {
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(1, { action: 'booking.created' }), ev(2, { action: 'booking.cancelled' })] });
    expect((await call(tOwner, 'GET', '/api/notifications/unread-count')).body.unread).toBe(2);
    const list = (await call(tOwner, 'POST', '/api/notifications/list', {})).body.notifications;
    expect((await call(tManager, 'POST', '/api/notifications/read', { ids: [list[0].id] })).body.marked).toBe(0);    // not theirs... they have their own copies
    expect((await call(tOwner, 'GET', '/api/notifications/unread-count')).body.unread).toBe(2);
    expect((await call(tOwner, 'POST', '/api/notifications/read', { ids: [list[0].id] })).body.marked).toBe(1);
    expect((await call(tOwner, 'POST', '/api/notifications/list', { unreadOnly: true })).body.notifications).toHaveLength(1);
    expect((await call(tOwner, 'POST', '/api/notifications/read', { all: true })).body.marked).toBe(1);
    expect((await call(tOwner, 'GET', '/api/notifications/unread-count')).body.unread).toBe(0);
    expect((await call(tOwner, 'POST', '/api/notifications/read', {})).status).toBe(400);
  });

  it('a push failure never loses or blocks the saved notification', async () => {
    const bad = createActivityService({ store: astore, users: store, auth, now: () => T, publish: () => { throw new Error('socket down'); } });
    expect(await bad.notify([owner.userId], { type: 'x', title: 'hello' })).toBe(1);
    expect((await astore.unreadCount(owner.userId))).toBe(1);
  });

  it('retention is Owner-only, keeps at least 30 days, and removes only old rows; it is audited', async () => {
    await call(tOfficer, 'POST', '/api/activity', { events: [ev(1, { occurredAt: new Date(T - 80 * 86400e3).toISOString() }), ev(2)] });
    expect((await call(tManager, 'POST', '/api/activity/prune', { olderThanDays: 60 })).status).toBe(403);
    expect((await call(tOwner, 'POST', '/api/activity/prune', { olderThanDays: 5 })).status).toBe(400);
    const r = await call(tOwner, 'POST', '/api/activity/prune', { olderThanDays: 60 }); expect(r.body.removed).toBe(1);
    expect((await astore.listEvents({})).events.map((e) => e.recordRef)).toEqual(['BK-2']);
    expect((await store.listAudit()).map((a) => a.action)).toContain('activity.pruned');
  });

  it('every activity and notification endpoint needs a signed-in person', async () => {
    for (const [m, p] of [['POST', '/api/activity'], ['POST', '/api/activity/list'], ['POST', '/api/activity/summary'], ['POST', '/api/activity/prune'], ['POST', '/api/notifications/list'], ['GET', '/api/notifications/unread-count'], ['POST', '/api/notifications/read']]) {
      const r = await d.dispatch({ method: m, path: p, body: {}, headers: { 'x-forwarded-proto': 'https' }, ip: '2.2.2.2' }); expect(r.status).toBe(401);
    }
  });

  it('server.js and app.js really connect the activity service', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8'); const app = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
    for (const n of ['createPgActivityStore', 'createActivityService', 'staff, activity']) expect(src.includes(n)).toBe(true);
    expect(app.includes('staff, activity')).toBe(true);
  });
});
