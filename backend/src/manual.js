'use strict';
/**
 * Offline minutes added by hand. A school sometimes uses the app while its screens are offline and the time never reaches the server;
 * an admin can add those minutes to a school's classes. Each entry is one record in usage_daily, marked manual:true, so it counts in
 * hours (school, class, day) but never as a screen or as a chapter opened, and it can be removed again.
 *
 *   usage_daily  { _id: "manual|<uuid>", manual: true, deviceId: "manual", platform: "manual", school, date, cls, page: "manual", chapter: null, sec, note, addedBy, addedAt }
 */
const crypto = require('crypto');
const db = require('./db');
const schools = require('./schools');

const ALL = [6, 7, 8, 9, 10];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const col = () => db.get().collection('usage_daily');
const today = () => new Date().toISOString().slice(0, 10);

/** { ok } or { error }: the school must already exist, classes 6 to 10, whole minutes 1 to 10000, a real date that is not in the future */
async function add(b, by) {
  b = b || {};
  const k = schools.key(b.school);
  const stored = k ? (await db.get().collection('devices').distinct('school')).filter((n) => schools.key(n) === k) : [];
  if (!stored.length) return { error: 'That school is not in Analytics yet. It needs at least one registered screen.' };
  const classes = [...new Set((Array.isArray(b.classes) ? b.classes : []).map(Number).filter((c) => ALL.includes(c)))].sort((a, c) => a - c);
  if (!classes.length) return { error: 'Choose at least one class (6 to 10).' };
  const minutes = Number(b.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10000) return { error: 'Minutes must be a whole number from 1 to 10000 (for each class).' };
  const date = b.date == null || b.date === '' ? today() : String(b.date);
  if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) return { error: 'The date is not valid.' };
  if (date > new Date(Date.now() + 864e5).toISOString().slice(0, 10)) return { error: 'The date cannot be in the future.' };
  const note = String(b.note || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
  const school = schools.tidy(stored[0]), now = new Date();
  const docs = classes.map((cls) => ({ _id: 'manual|' + crypto.randomUUID(), manual: true, deviceId: 'manual', platform: 'manual', school: stored[0], date, cls, page: 'manual', chapter: null,
    sec: minutes * 60, note, addedBy: String(by || ''), addedAt: now }));
  await col().insertMany(docs);
  return { ok: true, school, entries: docs.map(view) };
}

const view = (x) => ({ id: x._id, school: x.school, date: x.date, cls: x.cls, minutes: Math.round(x.sec / 60), note: x.note || '', addedBy: x.addedBy || '', addedAt: x.addedAt });

/** the manual entries of one school, newest first */
async function list(school) {
  const k = schools.key(school);
  const names = (await db.get().collection('devices').distinct('school')).filter((n) => schools.key(n) === k);
  if (!names.length) return [];
  return (await col().find({ manual: true, school: { $in: names } }).sort({ date: -1, addedAt: -1 }).limit(500).toArray()).map(view);
}

async function remove(id) {
  const r = await col().deleteOne({ _id: String(id), manual: true });      // only ever a manual entry, never a screen's real record
  return r.deletedCount ? { ok: true } : { notFound: true };
}

module.exports = { add, list, remove };
