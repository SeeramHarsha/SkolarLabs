'use strict';
/**
 * School licences: a school is given a 4-digit PIN, a screen limit, an end date and the classes it may use.
 * A screen (Windows, Linux or Android app) is set up by typing the PIN; it then checks in every few minutes and picks up
 * any change made here (new end date, classes, switched off, screen removed) without anyone visiting the class.
 *
 *   licences   { _id: uuid, name, pin: "0000".."9999", maxScreens, expiry: "YYYY-MM-DD", classes: [6..10], active, createdAt, updatedAt }
 *   devices    a screen set up with a PIN also has   licenceId, fixedClass (one-class screens), allowClasses (null = all of the school's)
 */
const crypto = require('crypto');
const db = require('./db');
const schools = require('./schools');

const ALL = [6, 7, 8, 9, 10];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const col = () => db.get().collection('licences');

const cleanClasses = (v) => [...new Set((Array.isArray(v) ? v : []).map(Number).filter((c) => ALL.includes(c)))].sort((a, b) => a - b);

/** true when the date is valid and today is after it (the last day still counts) */
function ended(expiry) {
  if (!DATE_RE.test(String(expiry || ''))) return true;
  return new Date().toISOString().slice(0, 10) > expiry;
}
const status = (l) => (!l.active ? 'off' : ended(l.expiry) ? 'expired' : 'active');

/** what the admin typed: { ok, value } or { error } */
function clean(b, partial) {
  b = b || {};
  const v = {};
  if (!partial || b.name !== undefined) {
    const name = schools.tidy(b.name).slice(0, 80);
    if (name.length < 2) return { error: 'Please enter the school name.' };
    v.name = name;
  }
  if (!partial || b.maxScreens !== undefined) {
    const n = Number(b.maxScreens);
    if (!Number.isInteger(n) || n < 1 || n > 1000) return { error: 'The screen limit must be a whole number from 1 to 1000.' };
    v.maxScreens = n;
  }
  if (!partial || b.expiry !== undefined) {
    const m = DATE_RE.exec(String(b.expiry || ''));
    const d = m && new Date(b.expiry + 'T00:00:00Z');
    if (!m || isNaN(d) || d.toISOString().slice(0, 10) !== b.expiry) return { error: 'Please choose a valid end date.' };
    v.expiry = b.expiry;
  }
  if (!partial || b.classes !== undefined) {
    const c = cleanClasses(b.classes);
    if (!c.length) return { error: 'Please allow at least one class.' };
    v.classes = c;
  }
  if (b.active !== undefined) v.active = b.active !== false;
  return { ok: true, value: v };
}

/** another licence for the same school (capitals, spaces and punctuation do not matter) */
async function sameName(name, exceptId) {
  const k = schools.key(name);
  return (await col().find({}, { projection: { name: 1 } }).toArray()).some((l) => l._id !== exceptId && schools.key(l.name) === k);
}

/** a 4-digit PIN no other school has */
async function freshPin() {
  for (let i = 0; i < 200; i++) {
    const pin = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    if (!(await col().findOne({ pin }))) return pin;
  }
  throw new Error('No free PIN left.');
}

const usedScreens = (id, exceptDeviceId) => db.get().collection('devices').countDocuments({ licenceId: id, revoked: { $ne: true }, ...(exceptDeviceId ? { _id: { $ne: exceptDeviceId } } : {}) });

/** the classes one screen may open: the school's, narrowed by the screen's own list; a one-class screen only its class */
function screenClasses(lic, dev) {
  let c = lic.classes.slice();
  if (Array.isArray(dev.allowClasses) && dev.allowClasses.length) c = c.filter((x) => dev.allowClasses.includes(x));
  if (dev.kind === 'classroom') return c.includes(Number(dev.fixedClass)) ? [Number(dev.fixedClass)] : [];
  return c;
}
/** what a screen is told when it checks in */
function forScreen(lic, dev) {
  const classes = screenClasses(lic, dev);
  let st = status(lic);
  if (st === 'active' && !classes.length) st = 'reconfigure';          // its class was taken away: ask for the PIN again to pick another
  return { status: st, school: lic.name, expiry: lic.expiry, classes, schoolClasses: lic.classes, kind: dev.kind, section: dev.section || '', label: dev.label || '' };
}

/** after a change to a licence, the stored screen records follow it (the usage reports read them) */
async function syncScreens(lic) {
  const devs = await db.get().collection('devices').find({ licenceId: lic._id }).toArray();
  for (const d of devs) await db.get().collection('devices').updateOne({ _id: d._id }, { $set: { school: lic.name, expiry: lic.expiry, classes: screenClasses(lic, d) } });
}

/** renaming a school moves its history too, so the reports keep one school */
async function renameHistory(from, to) {
  if (!from || from === to) return;
  const d = db.get();
  for (const c of ['devices', 'usage_daily', 'chapters', 'sessions']) await d.collection(c).updateMany({ school: from }, { $set: { school: to } });
  for (const u of await d.collection('users').find({ schools: from }).toArray()) {
    await d.collection('users').updateOne({ _id: u._id }, { $set: { schools: [...new Set(u.schools.map((n) => (n === from ? to : n)))] } });
  }
}

async function list() {
  const all = await col().find().sort({ name: 1 }).toArray();
  const counts = await db.get().collection('devices').aggregate([{ $match: { licenceId: { $in: all.map((l) => l._id) }, revoked: { $ne: true } } }, { $group: { _id: '$licenceId', n: { $sum: 1 } } }]).toArray();
  const used = Object.fromEntries(counts.map((c) => [c._id, c.n]));
  return all.map((l) => ({ ...view(l), used: used[l._id] || 0 }));
}
const view = (l) => ({ id: l._id, name: l.name, pin: l.pin, maxScreens: l.maxScreens, expiry: l.expiry, classes: l.classes, active: l.active, status: status(l), createdAt: l.createdAt, updatedAt: l.updatedAt });

async function create(body) {
  const r = clean(body, false); if (r.error) return r;
  const name = await schools.canonical(r.value.name);         // the same spelling the reports already use for this school
  if (await sameName(name)) return { error: 'This school already has a licence.' };
  const now = new Date();
  const doc = { _id: crypto.randomUUID(), ...r.value, name, active: r.value.active !== false, pin: await freshPin(), createdAt: now, updatedAt: now };
  try { await col().insertOne(doc); } catch (e) { if (e && e.code === 11000) return { error: 'Please try again.' }; throw e; }
  return { ok: true, licence: { ...view(doc), used: 0 } };
}

async function update(id, body) {
  const l = await col().findOne({ _id: String(id) }); if (!l) return { notFound: true };
  const r = clean(body, true); if (r.error) return r;
  if (r.value.name && r.value.name !== l.name && await sameName(r.value.name, l._id)) return { error: 'Another licence already uses that school name.' };
  const next = { ...l, ...r.value, updatedAt: new Date() };
  await col().updateOne({ _id: l._id }, { $set: { ...r.value, updatedAt: next.updatedAt } });
  if (r.value.name) await renameHistory(l.name, r.value.name);
  await syncScreens(next);
  return { ok: true, licence: { ...view(next), used: await usedScreens(l._id) } };
}

async function newPin(id) {
  const l = await col().findOne({ _id: String(id) }); if (!l) return { notFound: true };
  const pin = await freshPin();
  await col().updateOne({ _id: l._id }, { $set: { pin, updatedAt: new Date() } });
  return { ok: true, pin };
}

/** a licence can be deleted once none of its screens is still set up */
async function remove(id) {
  const l = await col().findOne({ _id: String(id) }); if (!l) return { notFound: true };
  if (await usedScreens(l._id)) return { error: 'Remove its screens first, or switch the licence off instead.' };
  await col().deleteOne({ _id: l._id });
  return { ok: true };
}

async function screens(id) {
  const l = await col().findOne({ _id: String(id) }); if (!l) return null;
  const devs = await db.get().collection('devices').find({ licenceId: l._id }).sort({ registeredAt: 1 }).toArray();
  return devs.map((d) => ({ id: d._id, label: d.label || '', platform: d.platform, appVersion: d.appVersion, kind: d.kind, fixedClass: d.fixedClass || null, section: d.section || '',
    allowClasses: d.allowClasses || null, classes: screenClasses(l, d), revoked: !!d.revoked, registeredAt: d.registeredAt, lastSeen: d.lastSeen }));
}

/** narrow one screen to some of the school's classes (null or empty = all of them) */
async function setScreenClasses(deviceId, classes) {
  const d = await db.get().collection('devices').findOne({ _id: String(deviceId) });
  if (!d || !d.licenceId) return { notFound: true };
  const l = await col().findOne({ _id: d.licenceId }); if (!l) return { notFound: true };
  const c = cleanClasses(classes);
  const allow = c.length && c.length < ALL.length ? c : null;
  if (allow && !allow.some((x) => l.classes.includes(x))) return { error: 'Pick at least one of the classes this school is allowed.' };
  const next = { ...d, allowClasses: allow };
  await db.get().collection('devices').updateOne({ _id: d._id }, { $set: { allowClasses: allow, classes: screenClasses(l, next) } });
  return { ok: true, classes: screenClasses(l, next) };
}

const byPin = (pin) => (/^\d{4}$/.test(String(pin || '')) ? col().findOne({ pin: String(pin) }) : null);
const byId = (id) => col().findOne({ _id: String(id) });

async function indexes() { await col().createIndexes([{ key: { pin: 1 }, unique: true }, { key: { name: 1 } }]); await db.get().collection('devices').createIndex({ licenceId: 1 }); }

module.exports = { ALL, cleanClasses, ended, status, clean, list, create, update, newPin, remove, screens, setScreenClasses, byPin, byId, usedScreens, screenClasses, forScreen, indexes };
