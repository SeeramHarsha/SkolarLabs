'use strict';
// End-to-end check against a real (temporary) MongoDB:  npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');

let mongod, server, base, cookie = '';

before(async () => {
  mongod = await MongoMemoryServer.create();
  Object.assign(process.env, { MONGODB_URI: mongod.getUri(), MONGODB_DB: 'test', JWT_SECRET: 'x'.repeat(40), ENROLL_KEY: 'enroll-secret', ADMIN_EMAIL: 'admin@test.org', ADMIN_PASSWORD: 'correct horse battery', PORT: '0', FRONTEND_ORIGINS: 'https://dash.example.org', CONTENT_KEY: 'ab'.repeat(32) });
  const { start } = require('../src/server');
  server = await start();
  await server.ready;
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => { server.close(); await require('../src/db').close(); await mongod.stop(); });

const call = async (path, { method = 'GET', body, headers = {}, auth = true } = {}) => {
  const r = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(auth && cookie ? { authorization: 'Bearer ' + cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch (e) { /* csv */ }
  return { status: r.status, json, text, headers: r.headers };
};
const today = new Date().toISOString().slice(0, 10);
const payload = (sec) => ({ device: { school: 'Test School', label: 'Smart class 8B', platform: 'android', appVersion: '2.1.0', kind: 'classroom', section: 'B', classes: [8], expiry: '2099-01-01' },
  days: { [today]: { sec: sec + 30, pages: { '8/2': sec, dash: 30 } } }, chapters: { '8/2': { sec, opens: 2, first: new Date().toISOString(), last: new Date().toISOString() } },
  sessions: [{ start: '2026-10-13T08:00:00.000Z', end: '2026-10-13T08:20:00.000Z', cls: 8, section: 'B', sec }] });

let dev;
test('health and sign in', async () => {
  assert.equal((await call('/status')).status, 200);
  assert.equal((await call('/api/overview', { auth: false })).status, 401);
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { email: 'admin@test.org', password: 'wrong password!!' } })).status, 401);
  const r = await call('/api/auth/login', { method: 'POST', body: { email: 'admin@test.org', password: 'correct horse battery' } });
  assert.equal(r.status, 200);
  cookie = r.json.token; assert.ok(r.json.token.split('.').length === 3);     // a signed token (named `cookie` below only to keep this file small)
  assert.equal((await call('/api/auth/me', { auth: false })).status, 401);
  assert.equal((await call('/api/auth/me', { headers: { authorization: 'Bearer not.a.token-at-all-xxxxxxxxxx' }, auth: false })).status, 401);
  assert.equal((await call('/api/auth/me')).json.user.role, 'admin');
});

test('device registration needs the enrollment key', async () => {
  assert.equal((await call('/api/v1/devices/register', { method: 'POST', body: payload(1).device, auth: false })).status, 401);
  assert.equal((await call('/api/v1/devices/register', { method: 'POST', body: payload(1).device, headers: { 'x-enroll-key': 'nope' }, auth: false })).status, 401);
  const r = await call('/api/v1/devices/register', { method: 'POST', body: payload(1).device, headers: { 'x-enroll-key': 'enroll-secret' }, auth: false });
  assert.equal(r.status, 201); dev = r.json;
  assert.match(dev.deviceId, /^[0-9a-f-]{36}$/); assert.match(dev.token, /^[0-9a-f]{64}$/);
});

test('ingest is protected, validated and never double counts', async () => {
  const bad = await call('/api/v1/ingest', { method: 'POST', body: payload(100), auth: false });
  assert.equal(bad.status, 401);
  assert.equal((await call('/api/v1/ingest', { method: 'POST', body: payload(100), headers: { authorization: `Bearer ${dev.deviceId}.${'0'.repeat(64)}` }, auth: false })).status, 401);
  const H = { authorization: `Bearer ${dev.deviceId}.${dev.token}` };
  assert.equal((await call('/api/v1/ingest', { method: 'POST', body: payload(600), headers: H, auth: false })).status, 200);
  assert.equal((await call('/api/v1/ingest', { method: 'POST', body: payload(600), headers: H, auth: false })).status, 200);   // same data again
  let o = (await call(`/api/overview?from=${today}&to=${today}`)).json;
  assert.equal(o.kpis.lessonHours, 0.17);                                                                                         // 600 s once, not twice
  assert.equal(o.kpis.activeDevices, 1);
  assert.equal((await call('/api/v1/ingest', { method: 'POST', body: payload(900), headers: H, auth: false })).status, 200);   // device grew to 900 s
  o = (await call(`/api/overview?from=${today}&to=${today}`)).json;
  assert.equal(o.kpis.lessonHours, 0.25);
  assert.equal(o.byClass.find((c) => c.cls === 8).hours, 0.25);
  // junk is ignored, not stored
  const junk = payload(60); junk.days['2026-13-45'] = { pages: { '8/2': 99999 } }; junk.days[today].pages['99/99'] = 5000; junk.days[today].pages['8/2'] = 7e9;
  assert.equal((await call('/api/v1/ingest', { method: 'POST', body: junk, headers: H, auth: false })).status, 200);
  o = (await call(`/api/overview?from=${today}&to=${today}`)).json;
  assert.ok(o.kpis.lessonHours <= 24.01);
});

test('numbers for schools, screens, chapters and CSV', async () => {
  assert.equal((await call('/api/schools')).json.schools[0].school, 'Test School');
  const d = (await call('/api/devices')).json.devices[0]; assert.equal(d.status, 'online'); assert.equal(d.label, 'Smart class 8B');
  const det = await call(`/api/devices/${d.id}`); assert.equal(det.status, 200); assert.equal(det.json.sessions.length, 1);
  assert.equal((await call('/api/devices/not-a-real-id')).status, 404);
  assert.equal((await call('/api/chapters')).json.chapters[0].page, '8/2');
  const cw = (await call('/api/classes')).json.classes.find((c) => c.cls === 8); assert.equal(cw.schools, 1); assert.ok(cw.hours > 0); assert.equal(cw.chaptersTotal, 27);
  const cd = await call('/api/classes/8'); assert.equal(cd.status, 200); assert.equal(cd.json.schools[0].school, 'Test School'); assert.equal(cd.json.sections[0].section, 'B');
  assert.equal((await call('/api/classes/3')).status, 404);
  assert.equal((await call('/api/schools/Test%20School')).json.classSections[0].section, 'B');
  const csv = await call('/api/export.csv'); assert.equal(csv.status, 200); assert.match(csv.text, /date,school,screen/);
});

test('a viewer limited to other schools sees nothing; revoked screens are cut off; logins are safe', async () => {
  assert.equal((await call('/api/users', { method: 'POST', body: { email: 'v@test.org', password: 'short' } })).status, 400);
  assert.equal((await call('/api/users', { method: 'POST', body: { email: 'v@test.org', password: 'a long viewer password', role: 'viewer', schools: ['Other School'] } })).status, 201);
  const own = cookie;
  const r = await call('/api/auth/login', { method: 'POST', body: { email: 'v@test.org', password: 'a long viewer password' }, auth: false });
  cookie = r.json.token;
  assert.equal((await call('/api/schools')).json.schools.length, 0);
  assert.equal((await call(`/api/overview?school=Test%20School`)).json.kpis.activeDevices === undefined, true);
  assert.equal((await call('/api/users')).status, 403);
  assert.equal((await call(`/api/devices/${dev.deviceId}`)).status, 404);
  cookie = own;
  assert.equal((await call(`/api/devices/${dev.deviceId}/revoke`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await call('/api/v1/ingest', { method: 'POST', body: payload(5), headers: { authorization: `Bearer ${dev.deviceId}.${dev.token}` }, auth: false })).status, 401);
  assert.equal((await call('/api/users/admin@test.org', { method: 'DELETE' })).status, 400);            // can't delete yourself / the last admin
});

test('one school = one combined progress, however many screens it has', async () => {
  const reg = async (school, label) => (await call('/api/v1/devices/register', { method: 'POST', headers: { 'x-enroll-key': 'enroll-secret' }, auth: false,
    body: { school, label, platform: 'windows', kind: 'classroom', classes: [8], section: 'A', expiry: '2099-01-01' } })).json;
  const a = await reg('Combined School', 'Smart class 8A'), b = await reg('  combined   SCHOOL ', 'Smart class 6B');      // different spelling, same school
  const send = (dv, pages, chapters) => call('/api/v1/ingest', { method: 'POST', auth: false, headers: { authorization: `Bearer ${dv.deviceId}.${dv.token}` },
    body: { days: { [today]: { sec: Object.values(pages).reduce((x, y) => x + y, 0), pages } }, chapters, sessions: [] } });
  const ch = (sec) => ({ sec, opens: 1, first: new Date().toISOString(), last: new Date().toISOString() });
  assert.equal((await send(a, { '8/2': 1800, '8/3': 1800, dash: 600 }, { '8/2': ch(1800), '8/3': ch(1800) })).status, 200);
  assert.equal((await send(b, { '6/1': 3600, '8/2': 1800 }, { '6/1': ch(3600), '8/2': ch(1800) })).status, 200);

  const list = (await call(`/api/schools?from=${today}&to=${today}`)).json.schools.filter((s) => /combined/i.test(s.school));
  assert.equal(list.length, 1);                                    // ONE school, not two
  assert.equal(list[0].school, 'Combined School'); assert.equal(list[0].devices, 2);

  const r = await call(`/api/schools/${encodeURIComponent('combined school')}?from=${today}&to=${today}`);   // any capitalisation finds it
  assert.equal(r.status, 200);
  const d = r.json;
  assert.equal(d.school, 'Combined School');
  assert.equal(d.kpis.totalHours, 2.67); assert.equal(d.kpis.lessonHours, 2.5);                                // (4200 + 5400) s = 9600 s all pages; lessons only = 9000 s
  assert.equal(d.kpis.screens, 2); assert.equal(d.kpis.activeScreens, 2);
  assert.equal(d.screens.length, 2);
  const c8 = d.byClass.find((c) => c.cls === 8), c6 = d.byClass.find((c) => c.cls === 6);
  assert.equal(c8.hours, 1.5); assert.equal(c8.chaptersUsed, 2); assert.equal(c8.chaptersTotal, 27);          // chapters 8/2 and 8/3 counted once each
  assert.equal(c6.chaptersUsed, 1);
  const top = d.chapters.find((x) => x.page === '8/2'); assert.equal(top.screens, 2); assert.equal(top.hours, 1);   // both screens used 8/2: 1 h together
  assert.equal((await call('/api/schools/Nope%20School')).status, 404);
});

test('browsers: only the dashboard\x27s own address may call the dashboard API; apps may call the device API from anywhere', async () => {
  const pre = (path, origin) => fetch(base + path, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
  let r = await pre('/api/overview', 'https://dash.example.org');
  assert.equal(r.status, 204); assert.equal(r.headers.get('access-control-allow-origin'), 'https://dash.example.org');
  r = await pre('/api/overview', 'https://evil.example.net');
  assert.equal(r.headers.get('access-control-allow-origin'), null);                                   // not allowed: the browser blocks it
  r = await pre('/api/v1/ingest', 'https://localhost');                                          // an Android app
  assert.equal(r.status, 204); assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/does-not-exist')).status, 404);
});

test('a misconfigured or database-less server still starts and listens (Cloud Run needs that) and says what is wrong', async () => {
  const { spawn } = require('node:child_process'), path = require('node:path');
  const run = async (env, port) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], { env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port), READY_WAIT_MS: '500', ...env }, stdio: 'ignore' });
    try {
      let r = null;
      for (let i = 0; i < 40 && !r; i++) { try { r = await fetch('http://127.0.0.1:' + port + '/status'); } catch (e) { await new Promise((x) => setTimeout(x, 250)); } }
      assert.ok(r, 'the server must be listening');
      return { status: r.status, body: await r.json(), api: await fetch('http://127.0.0.1:' + port + '/api/overview') };
    } finally { child.kill(); }
  };
  let r = await run({}, 18771);                                                       // nothing configured at all
  assert.equal(r.status, 503); assert.match(r.body.problem, /MONGODB_URI is not set/); assert.equal(r.api.status, 503);
  r = await run({ MONGODB_URI: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=500', JWT_SECRET: 'j'.repeat(40) }, 18772);   // database unreachable
  assert.equal(r.status, 503); assert.match(r.body.problem, /Cannot reach the database|Starting up/);
});

test('the first request after a cold start waits for the database instead of failing', async () => {
  const { state } = require('../src/server');
  state.ready = false;                                                    // pretend the server has just woken up
  setTimeout(() => { state.ready = true; }, 700);                         // ...and the database connects a moment later
  const t0 = Date.now();
  const r = await fetch(base + '/api/auth/me');
  assert.equal(r.status, 401);                                            // it reached the real handler (not a 503 "not ready")
  assert.ok(Date.now() - t0 >= 500, 'the request was held until the database was ready');
  assert.equal(state.ready, true);
});

test('registering the same screen twice (same clientId + secret) never creates a second screen', async () => {
  const body = (extra) => ({ school: 'Idempotent School', label: 'Panel', platform: 'android', classes: [8], kind: 'classroom', expiry: '2099-01-01', ...extra });
  const clientId = '123e4567-e89b-42d3-a456-426614174000', token = 'a'.repeat(64);
  const post = (b) => call('/api/v1/devices/register', { method: 'POST', headers: { 'x-enroll-key': 'enroll-secret' }, auth: false, body: b });
  const first = await post(body({ clientId, token }));
  assert.equal(first.status, 201);
  const second = await Promise.all([post(body({ clientId, token })), post(body({ clientId, token }))]);            // a page that left + a retry, at the same moment
  for (const r of second) { assert.equal(r.status === 200 || r.status === 201, true); assert.equal(r.json.deviceId, first.json.deviceId); }
  const count = (await call('/api/devices?school=Idempotent%20School')).json.devices.length;
  assert.equal(count, 1);
  assert.equal((await post(body({ clientId, token: 'b'.repeat(64) }))).status, 409);                         // someone else claiming that screen
  const H = { authorization: 'Bearer ' + first.json.deviceId + '.' + token };                           // the app's own secret is the device token
  assert.equal((await call('/api/v1/ingest', { method: 'POST', headers: H, auth: false, body: payload(30) })).status, 200);
});

test('the same school typed with different spaces, capitals or punctuation is ONE school, new and already stored', async () => {
  const reg = (school, label) => call('/api/v1/devices/register', { method: 'POST', headers: { 'x-enroll-key': 'enroll-secret' }, auth: false, body: { ...payload(1).device, school, label, classes: [6] } });
  for (const [n, name] of ['Moon Valley School', 'moon  valley school ', 'MOON-VALLEY SCHOOL', 'MoonValleySchool'].entries()) assert.equal((await reg(name, 'Screen ' + n)).status, 201);
  const list = (await call('/api/schools')).json.schools.filter((x) => /moon/i.test(x.school));
  assert.equal(list.length, 1); assert.equal(list[0].school, 'Moon Valley School'); assert.equal(list[0].devices, 4);
  // data that was stored split before this fix is joined when the server starts (mergeAll)
  const db = require('../src/db').get();
  await db.collection('devices').insertOne({ _id: 'old-1', school: 'Star  Public  School', label: 'a', platform: 'windows', classes: [8], registeredAt: new Date('2026-01-01'), lastSeen: new Date(), revoked: false, tokenHash: 'x' });
  await db.collection('devices').insertOne({ _id: 'old-2', school: 'star public school', label: 'b', platform: 'windows', classes: [8], registeredAt: new Date('2026-02-01'), lastSeen: new Date(), revoked: false, tokenHash: 'x' });
  await db.collection('usage_daily').insertOne({ _id: 'old-2|' + today + '|8/1', deviceId: 'old-2', school: 'star public school', platform: 'windows', date: today, page: '8/1', cls: 8, chapter: 1, sec: 600 });
  const merged = await require('../src/schools').mergeAll();
  assert.ok(merged.some((m) => m.main === 'Star Public School' && m.joined.length === 2));
  const star = (await call('/api/schools')).json.schools.filter((x) => /star/i.test(x.school));
  assert.equal(star.length, 1); assert.equal(star[0].devices, 2);
  assert.equal((await call('/api/schools/' + encodeURIComponent('STAR-public-school'))).json.school, 'Star Public School');     // any spelling opens the same school
});

test('school licences: PIN set-up, screen limit, classes, end date, switch off, removal', async () => {
  const crypto = require('crypto');
  const screen = () => ({ clientId: crypto.randomUUID(), token: crypto.randomBytes(32).toString('hex') });
  const dev = (path, body, headers = {}) => call('/api/v1' + path, { method: 'POST', body, headers, auth: false });
  const future = new Date(Date.now() + 200 * 864e5).toISOString().slice(0, 10);

  // only admins manage licences; bad input is refused
  assert.equal((await call('/api/licences', { auth: false })).status, 401);
  assert.equal((await call('/api/licences', { method: 'POST', body: { name: 'X', maxScreens: 2, expiry: future, classes: [8] } })).status, 400);
  assert.equal((await call('/api/licences', { method: 'POST', body: { name: 'Green Valley School', maxScreens: 0, expiry: future, classes: [8] } })).status, 400);
  assert.equal((await call('/api/licences', { method: 'POST', body: { name: 'Green Valley School', maxScreens: 2, expiry: future, classes: [11] } })).status, 400);
  const made = await call('/api/licences', { method: 'POST', body: { name: 'Green Valley School', maxScreens: 2, expiry: future, classes: [7, 8, 9] } });
  assert.equal(made.status, 201); const lic = made.json.licence;
  assert.match(lic.pin, /^\d{4}$/); assert.equal(lic.used, 0); assert.equal(lic.status, 'active');
  assert.equal((await call('/api/licences', { method: 'POST', body: { name: 'green  valley school', maxScreens: 1, expiry: future, classes: [8] } })).status, 400);   // same school, other spelling

  // wrong PIN; right PIN tells the school, end date and classes
  const wrong = lic.pin === '0000' ? '0001' : '0000';
  assert.equal((await dev('/pin/check', { pin: wrong })).status, 401);
  const chk = await dev('/pin/check', { pin: lic.pin });
  assert.equal(chk.status, 200); assert.equal(chk.json.school, 'Green Valley School'); assert.deepEqual(chk.json.classes, [7, 8, 9]); assert.deepEqual(chk.json.screens, { used: 0, max: 2 });

  // set up: a class outside the licence is refused; then two screens fill the limit; the third is refused
  const a = screen(), b = screen(), c = screen();
  assert.equal((await dev('/pin/enroll', { pin: lic.pin, ...a, kind: 'classroom', fixedClass: 10, section: 'A', platform: 'linux' })).status, 400);
  const ea = await dev('/pin/enroll', { pin: lic.pin, ...a, kind: 'classroom', fixedClass: 8, section: 'b', label: 'Smart class 8B', platform: 'linux', appVersion: '2.2.0' });
  assert.equal(ea.status, 201); assert.equal(ea.json.contentKey, 'ab'.repeat(32)); assert.deepEqual(ea.json.licence.classes, [8]); assert.equal(ea.json.licence.school, 'Green Valley School');
  const eb = await dev('/pin/enroll', { pin: lic.pin, ...b, kind: 'student', platform: 'android' });
  assert.equal(eb.status, 201); assert.deepEqual(eb.json.licence.classes, [7, 8, 9]);
  assert.equal((await dev('/pin/check', { pin: lic.pin, ...c })).status, 403);
  assert.equal((await dev('/pin/enroll', { pin: lic.pin, ...c, kind: 'student' })).status, 403);
  // the same screen changing its class keeps its slot
  const again = await dev('/pin/enroll', { pin: lic.pin, ...a, kind: 'classroom', fixedClass: 9, section: 'C', platform: 'linux' });
  assert.equal(again.status, 200); assert.equal(again.json.deviceId, ea.json.deviceId); assert.deepEqual(again.json.licence.classes, [9]);
  assert.equal((await call('/api/licences')).json.licences.find((x) => x.id === lic.id).used, 2);

  // check-in sees dashboard changes: end date, classes, one screen narrowed, switched off
  const HA = { authorization: `Bearer ${ea.json.deviceId}.${a.token}` }, HB = { authorization: `Bearer ${eb.json.deviceId}.${b.token}` };
  assert.equal((await dev('/licence', {}, HA)).json.status, 'active');
  const later = new Date(Date.now() + 400 * 864e5).toISOString().slice(0, 10);
  assert.equal((await call('/api/licences/' + lic.id, { method: 'PATCH', body: { expiry: later, classes: [8, 9, 10] } })).status, 200);
  let r = (await dev('/licence', {}, HB)).json;
  assert.equal(r.expiry, later); assert.deepEqual(r.classes, [8, 9, 10]);
  assert.equal((await call('/api/devices/' + eb.json.deviceId + '/classes', { method: 'POST', body: { classes: [10] } })).status, 200);
  assert.deepEqual((await dev('/licence', {}, HB)).json.classes, [10]);
  assert.equal((await call('/api/licences/' + lic.id, { method: 'PATCH', body: { classes: [8, 10] } })).status, 200);
  assert.equal((await dev('/licence', {}, HA)).json.status, 'reconfigure');            // its class 9 was taken away
  // usage from a PIN screen is filed under the licence's school whatever the app says
  const ing = await dev('/ingest', { device: { school: 'Somewhere Else', classes: [6, 7, 8, 9, 10] }, days: { [today]: { sec: 60, pages: { '10/3': 50, '10/104': 10 } } } }, HB);
  assert.equal(ing.status, 200); assert.equal(ing.json.licence.status, 'active');
  const stored = (await call('/api/devices/' + eb.json.deviceId)).json;
  assert.equal(JSON.stringify(stored).includes('Somewhere Else'), false);
  // switched off -> screens are told; PIN refused
  await call('/api/licences/' + lic.id, { method: 'PATCH', body: { active: false } });
  assert.equal((await dev('/licence', {}, HB)).json.status, 'off');
  assert.equal((await dev('/pin/check', { pin: lic.pin })).status, 403);
  await call('/api/licences/' + lic.id, { method: 'PATCH', body: { active: true } });
  // new PIN: old one stops working, set-up screens carry on
  const np = (await call('/api/licences/' + lic.id + '/pin', { method: 'POST' })).json.pin;
  if (np !== lic.pin) assert.equal((await dev('/pin/check', { pin: lic.pin })).status, 401);
  assert.equal((await dev('/licence', {}, HB)).status, 200);
  // removing a screen locks it and frees a slot
  assert.equal((await call('/api/licences/' + lic.id)).status, 404);
  const scr = (await call('/api/licences/' + lic.id + '/screens')).json.screens;
  assert.equal(scr.length, 2);
  assert.equal((await call('/api/licences/' + lic.id, { method: 'DELETE' })).status, 400);       // still has screens
  await call('/api/devices/' + eb.json.deviceId + '/revoke', { method: 'POST', body: {} });
  assert.equal((await dev('/licence', {}, HB)).status, 410);
  assert.equal((await dev('/pin/enroll', { pin: np, ...c, kind: 'student' })).status, 201);
});

test('offline minutes added by hand: count as class time, never as a screen or a chapter, and can be removed', async () => {
  const school = encodeURIComponent('Test School');
  const detail = async () => (await call('/api/schools/' + school)).json;
  const before = await detail(), cls = (d, c) => d.byClass.find((x) => x.cls === c);
  assert.equal((await call('/api/schools/' + school + '/offline-usage', { method: 'POST', auth: false, body: { classes: [7], minutes: 5 } })).status, 401);   // admins only
  const bad = (body) => call('/api/schools/' + school + '/offline-usage', { method: 'POST', body });
  assert.equal((await bad({ classes: [], minutes: 400 })).status, 400);
  assert.equal((await bad({ classes: [11], minutes: 400 })).status, 400);
  assert.equal((await bad({ classes: [7], minutes: 0 })).status, 400);
  assert.equal((await bad({ classes: [7], minutes: 2.5 })).status, 400);
  assert.equal((await bad({ classes: [7], minutes: 400, date: '2999-01-01' })).status, 400);
  assert.equal((await call('/api/schools/' + encodeURIComponent('No Such School') + '/offline-usage', { method: 'POST', body: { classes: [7], minutes: 400 } })).status, 400);

  const add = await call('/api/schools/' + school + '/offline-usage', { method: 'POST', body: { classes: [7, 8, 9, 10], minutes: 400, note: 'offline lessons, added by hand' } });
  assert.equal(add.status, 201); assert.equal(add.json.entries.length, 4); assert.ok(add.json.entries.every((x) => x.minutes === 400 && x.date === today));
  const after = await detail();
  for (const c of [7, 9, 10]) { assert.equal(cls(after, c).hours, Math.round(400 / 60 * 100) / 100); assert.equal(cls(after, c).screens, 0); assert.equal(cls(after, c).chaptersUsed, 0); }
  assert.equal(Math.round((cls(after, 8).hours - cls(before, 8).hours) * 100) / 100, 6.67);          // class 8 also had real use
  assert.equal(after.kpis.screens, before.kpis.screens); assert.equal(after.kpis.activeScreens, before.kpis.activeScreens);   // never a screen
  assert.ok(after.kpis.totalHours > before.kpis.totalHours);
  assert.ok(after.chapters.every((x) => x.page !== 'manual'));                                          // never a chapter
  assert.equal((await call('/api/classes')).json.classes.find((x) => x.cls === 7).hours >= 6.67, true);

  const list = (await call('/api/schools/' + school + '/offline-usage')).json.entries;
  assert.equal(list.length, 4);
  assert.equal((await call('/api/offline-usage/' + encodeURIComponent('Test School|x|y'), { method: 'DELETE' })).status, 404);
  for (const e of list) assert.equal((await call('/api/offline-usage/' + encodeURIComponent(e.id), { method: 'DELETE' })).status, 200);
  const gone = await detail();
  assert.equal(cls(gone, 7).hours, 0); assert.equal(cls(gone, 8).hours, cls(before, 8).hours); assert.equal(gone.kpis.totalHours, before.kpis.totalHours);
});
