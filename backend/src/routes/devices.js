'use strict';
/**
 * The two endpoints the apps call (Windows, Linux, Android):
 *   POST /api/v1/devices/register   header X-Enroll-Key   -> { deviceId, token }       (once per installed screen)
 *   POST /api/v1/ingest             Authorization: Bearer <deviceId>.<token>            (every few minutes)
 *
 * The ingest body carries the device's CUMULATIVE totals (what its local usage file holds), so sending the same data
 * twice, or after an offline week, can never double count: the server keeps the larger value ($max).
 */
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../config');
const db = require('../db');
const { sha256, safeEqual } = require('../auth');
const L = require('../licences');

const router = express.Router();

const PLATFORMS = ['windows', 'linux', 'android', 'other'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PAGE_RE = /^(dash|(6|7|8|9|10)\/([1-9]|1\d|2\d|10[1-9]|11\d))$/;      // 101+ = Mathematics chapter (number - 100)
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const num = (v, max) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n * 10) / 10, max) : null; };

function cleanMeta(m) {
  m = m || {};
  const classes = [...new Set((Array.isArray(m.classes) ? m.classes : []).map(Number).filter((c) => c >= 6 && c <= 10))].sort((a, b) => a - b);
  return {
    school: str(m.school, 80) || 'Unknown school',
    label: str(m.label, 40),
    platform: PLATFORMS.includes(m.platform) ? m.platform : 'other',
    appVersion: str(m.appVersion, 20),
    kind: m.kind === 'classroom' ? 'classroom' : 'student',
    section: str(m.section, 6),
    classes,
    expiry: DATE_RE.test(String(m.expiry || '')) ? m.expiry : null,
  };
}

const canonicalSchool = (name) => require('../schools').canonical(name);

const registerLimit = rateLimit({ windowMs: 60 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many registrations. Try again later.' } });
const ingestLimit = rateLimit({ windowMs: 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => (req.headers.authorization || req.ip).slice(0, 80), message: { error: 'Slow down.' } });

router.post('/devices/register', registerLimit, async (req, res) => {
  try {
    if (!config.enrollKey) return res.status(503).json({ error: 'Device registration is switched off on this server.' });
    if (!safeEqual(req.get('x-enroll-key') || '', config.enrollKey)) return res.status(401).json({ error: 'Wrong enrollment key.' });
    const meta = cleanMeta(req.body);
    meta.school = await canonicalSchool(meta.school);
    // The app may invent its own id + secret BEFORE registering. Then a repeated registration (a page left before the answer came
    // back, a retry after a dropped connection) returns the SAME screen instead of creating another one.
    const clientId = /^[0-9a-f-]{36}$/.test(String((req.body && req.body.clientId) || '')) ? req.body.clientId : null;
    const clientToken = /^[0-9a-f]{64}$/.test(String((req.body && req.body.token) || '')) ? req.body.token : null;
    const token = clientToken || crypto.randomBytes(32).toString('hex');
    const deviceId = crypto.randomUUID();
    const now = new Date();
    const devices = db.get().collection('devices');
    try {
      await devices.insertOne({ _id: deviceId, ...(clientId ? { clientId } : {}), ...meta, tokenHash: sha256(token), registeredAt: now, lastSeen: now, revoked: false });
      return res.status(201).json({ deviceId, token });
    } catch (e) {
      if (!(e && e.code === 11000 && clientId)) throw e;
      const ex = await devices.findOne({ clientId });
      if (ex && clientToken && !ex.revoked && safeEqual(sha256(clientToken), ex.tokenHash)) return res.status(200).json({ deviceId: ex._id, token });   // same screen again
      return res.status(409).json({ error: 'This screen is already registered.' });
    }
  } catch (e) { console.error('register', e); res.status(500).json({ error: 'Could not register the device.' }); }
});

async function deviceAuth(req, res, next) {
  try {
    const m = /^Bearer ([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(req.get('authorization') || '');
    if (!m) return res.status(401).json({ error: 'Missing device token.' });
    const d = await db.get().collection('devices').findOne({ _id: m[1] });
    if (d && !d.revoked && safeEqual(sha256(m[2]), d.tokenHash)) { req.device = d; return next(); }
    // a PIN screen switched off on the dashboard is told so (the app then asks for the PIN again)
    if (d && d.licenceId && d.revoked && safeEqual(sha256(m[2]), d.tokenHash)) return res.status(410).json({ status: 'removed', error: 'This screen was removed on the dashboard.' });
    return res.status(401).json({ error: 'This device is not allowed to send data.' });
  } catch (e) { res.status(500).json({ error: 'Server error.' }); }
}

router.post('/ingest', ingestLimit, deviceAuth, async (req, res) => {
  try {
    const d = req.device, b = req.body || {};
    const meta = cleanMeta({ ...d, ...(b.device || {}) });
    meta.school = await canonicalSchool(meta.school);
    let lic = null;
    if (d.licenceId) {                         // set up with a school PIN: the dashboard decides school, classes, end date, class and section
      lic = await L.byId(d.licenceId);
      Object.assign(meta, { school: lic ? lic.name : d.school, classes: lic ? L.screenClasses(lic, d) : d.classes, expiry: lic ? lic.expiry : d.expiry, kind: d.kind, section: d.section || '', label: d.label || '' });
    }
    const base = { deviceId: d._id, school: meta.school, platform: meta.platform };
    const now = new Date();
    const maxDay = new Date(now.getTime() + 36 * 3600e3).toISOString().slice(0, 10);
    const minDay = new Date(now.getTime() - 400 * 864e5).toISOString().slice(0, 10);

    const daily = [];
    for (const [date, v] of Object.entries(b.days && typeof b.days === 'object' ? b.days : {}).slice(0, 400)) {
      if (!DATE_RE.test(date) || date < minDay || date > maxDay || !v || typeof v.pages !== 'object') continue;
      for (const [page, sec] of Object.entries(v.pages).slice(0, 300)) {
        const s = num(sec, 86400); if (!PAGE_RE.test(page) || s === null || s === 0) continue;
        const [cls, chapter] = page === 'dash' ? [null, null] : page.split('/').map(Number);
        daily.push({ updateOne: { filter: { _id: `${d._id}|${date}|${page}` }, upsert: true,
          update: { $max: { sec: s }, $set: { school: base.school, platform: base.platform }, $setOnInsert: { deviceId: d._id, date, page, cls, chapter } } } });
      }
    }

    const chapters = [];
    for (const [page, v] of Object.entries(b.chapters && typeof b.chapters === 'object' ? b.chapters : {}).slice(0, 300)) {
      if (!PAGE_RE.test(page) || page === 'dash' || !v) continue;
      const [cls, chapter] = page.split('/').map(Number);
      chapters.push({ updateOne: { filter: { _id: `${d._id}|${page}` }, upsert: true, update: {
        $max: { sec: num(v.sec, 1e8) || 0, opens: Math.min(Math.max(parseInt(v.opens, 10) || 0, 0), 1e7), ...(ISO_RE.test(v.last) ? { last: v.last } : {}) },
        ...(ISO_RE.test(v.first) ? { $min: { first: v.first } } : {}),
        $set: { school: base.school },
        $setOnInsert: { deviceId: d._id, page, cls, chapter } } } });
    }

    const sessions = [];
    for (const s of (Array.isArray(b.sessions) ? b.sessions : []).slice(-500)) {
      if (!s || !ISO_RE.test(s.start) || !ISO_RE.test(s.end)) continue;
      const cls = Number(s.cls); if (!(cls >= 6 && cls <= 10)) continue;
      sessions.push({ updateOne: { filter: { _id: `${d._id}|${s.start}` }, upsert: true, update: {
        $max: { sec: num(s.sec, 86400) || 0, end: s.end }, $set: { school: base.school },
        $setOnInsert: { deviceId: d._id, start: s.start, cls, section: str(s.section, 6) } } } });
    }

    const jobs = [];
    if (daily.length) jobs.push(db.get().collection('usage_daily').bulkWrite(daily, { ordered: false }));
    if (chapters.length) jobs.push(db.get().collection('chapters').bulkWrite(chapters, { ordered: false }));
    if (sessions.length) jobs.push(db.get().collection('sessions').bulkWrite(sessions, { ordered: false }));
    jobs.push(db.get().collection('devices').updateOne({ _id: d._id }, { $set: { ...meta, lastSeen: now } }));
    await Promise.all(jobs);
    res.json({ ok: true, days: daily.length, chapters: chapters.length, sessions: sessions.length, ...(d.licenceId ? { licence: lic ? L.forScreen(lic, d) : { status: 'removed' } } : {}) });
  } catch (e) { console.error('ingest', e); res.status(500).json({ error: 'Could not save the data.' }); }
});

// ================================================================ school PIN (set up a screen without the 12-digit code)
// Wrong PINs are limited per internet address; right answers do not count.
const pinLimit = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many wrong PINs. Please wait 15 minutes and try again.' } });
const ID_RE = /^[0-9a-f-]{36}$/, TOKEN_RE = /^[0-9a-f]{64}$/;

/** the PIN's licence, or an answer explaining why it cannot be used */
async function pinLicence(pin) {
  const lic = await L.byPin(pin);
  if (!lic) return { code: 401, body: { error: 'That PIN is not right.' } };
  const st = L.status(lic);
  if (st === 'off') return { code: 403, body: { error: 'This school\'s licence is switched off. Please contact Botclub Labs.' } };
  if (st === 'expired') return { code: 403, body: { error: 'This school\'s licence ended on ' + lic.expiry + '. Please contact Botclub Labs to renew it.' } };
  return { lic };
}
/** the screen asking, when it already exists (set up before: changing its class must not use another slot) */
async function sameScreen(b) {
  if (!ID_RE.test(String(b.clientId || '')) || !TOKEN_RE.test(String(b.token || ''))) return null;
  const d = await db.get().collection('devices').findOne({ clientId: b.clientId });
  return d && !d.revoked && safeEqual(sha256(b.token), d.tokenHash) ? d : null;
}

// step 1: the PIN -> the school's name, end date and classes (the screen then picks how it is used)
router.post('/pin/check', pinLimit, async (req, res) => {
  try {
    const b = req.body || {}, p = await pinLicence(b.pin);
    if (!p.lic) return res.status(p.code).json(p.body);
    const me = await sameScreen(b), mine = me && me.licenceId === p.lic._id;
    const used = await L.usedScreens(p.lic._id);
    if (!mine && used >= p.lic.maxScreens) return res.status(403).json({ error: 'All ' + p.lic.maxScreens + ' screens of this school are already set up. Remove one on the dashboard first.' });
    res.json({ school: p.lic.name, expiry: p.lic.expiry, classes: L.screenClasses(p.lic, { kind: 'student', allowClasses: mine ? me.allowClasses : null }), screens: { used, max: p.lic.maxScreens }, current: mine ? { label: me.label || '', kind: me.kind, fixedClass: me.fixedClass || null, section: me.section || '' } : null });
  } catch (e) { console.error('pin/check', e); res.status(500).json({ error: 'Server error.' }); }
});

// step 2: set the screen up (or change its class) -> its id, the lesson key and what it may open
router.post('/pin/enroll', pinLimit, async (req, res) => {
  try {
    if (!config.contentKey) return res.status(503).json({ error: 'Setting up with a PIN is not switched on yet on this server. (' + config.contentKeyState + ')' });
    const b = req.body || {}, p = await pinLicence(b.pin);
    if (!p.lic) return res.status(p.code).json(p.body);
    const lic = p.lic;
    if (!ID_RE.test(String(b.clientId || '')) || !TOKEN_RE.test(String(b.token || ''))) return res.status(400).json({ error: 'Please update the app.' });
    const devices = db.get().collection('devices');
    const me = await sameScreen(b);
    const taken = !me && await devices.findOne({ clientId: b.clientId });
    if (taken) return res.status(409).json({ error: 'This screen is already set up.' });
    if (!(me && me.licenceId === lic._id) && await L.usedScreens(lic._id, me && me._id) >= lic.maxScreens) return res.status(403).json({ error: 'All ' + lic.maxScreens + ' screens of this school are already set up. Remove one on the dashboard first.' });

    const kind = b.kind === 'classroom' ? 'classroom' : 'student';
    const allow = me && me.licenceId === lic._id ? me.allowClasses || null : null;
    const open = L.screenClasses(lic, { kind: 'student', allowClasses: allow });
    const fixedClass = kind === 'classroom' ? Number(b.fixedClass) : null;
    if (kind === 'classroom' && !open.includes(fixedClass)) return res.status(400).json({ error: 'Please pick one of the classes this school is allowed.' });
    const meta = cleanMeta({ school: lic.name, label: b.label, platform: b.platform, appVersion: b.appVersion, kind, section: kind === 'classroom' ? b.section : '', classes: [], expiry: lic.expiry });
    const set = { ...meta, school: lic.name, licenceId: lic._id, fixedClass, allowClasses: allow, expiry: lic.expiry, lastSeen: new Date(), revoked: false };
    set.classes = L.screenClasses(lic, set);
    let id;
    if (me) { id = me._id; await devices.updateOne({ _id: id }, { $set: set }); }
    else { id = crypto.randomUUID(); await devices.insertOne({ _id: id, clientId: b.clientId, tokenHash: sha256(b.token), registeredAt: new Date(), ...set }); }
    res.status(me ? 200 : 201).json({ deviceId: id, contentKey: config.contentKey, licence: L.forScreen(lic, set) });
  } catch (e) {
    if (e && e.code === 11000) return res.status(409).json({ error: 'This screen is already set up.' });
    console.error('pin/enroll', e); res.status(500).json({ error: 'Could not set up the screen.' });
  }
});

// every start and every few minutes: is this screen still allowed, until when, which classes?
router.post('/licence', ingestLimit, deviceAuth, async (req, res) => {
  const d = req.device;
  if (!d.licenceId) return res.json({ status: 'legacy' });
  const lic = await L.byId(d.licenceId);
  if (!lic) return res.status(410).json({ status: 'removed', error: 'This school\'s licence was deleted.' });
  await db.get().collection('devices').updateOne({ _id: d._id }, { $set: { lastSeen: new Date(), ...(req.body && req.body.appVersion ? { appVersion: String(req.body.appVersion).slice(0, 20) } : {}) } });
  res.json(L.forScreen(lic, d));
});

module.exports = router;
