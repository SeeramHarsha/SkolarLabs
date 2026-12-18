'use strict';
const crypto = require('crypto');

const env = process.env;
const production = env.NODE_ENV === 'production';

// Settings that must exist in production. A missing one does NOT stop the server from starting (Cloud Run would then only say
// "failed to start and listen on PORT"); instead the server starts, answers /healthz with the problem, and refuses API calls.
const problems = [];
function need(name) {
  if (env[name]) return env[name];
  if (production) problems.push(`${name} is not set`);
  return null;
}

const list = (v) => String(v || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

const config = {
  production,
  problems,
  port: env.PORT !== undefined && env.PORT !== '' ? Number(env.PORT) : 8080,        // Cloud Run sets PORT
  mongoUri: need('MONGODB_URI') || 'mongodb://127.0.0.1:27017',
  dbName: env.MONGODB_DB || 'skolar',
  // signs the dashboard sign-in token; in production it must come from Secret Manager
  jwtSecret: need('JWT_SECRET') || crypto.randomBytes(32).toString('hex'),
  jwtHours: Number(env.JWT_HOURS) || 8,
  // web addresses allowed to call the dashboard API from a browser, e.g. https://skolar-frontend-xxxx.run.app (comma separated)
  frontendOrigins: list(env.FRONTEND_ORIGINS),
  // apps use this once to register a device; without it device registration is switched off
  enrollKey: env.ENROLL_KEY || null,
  // the key that opens the lessons (64 hex characters, admin-keys/content.key of the app build). Screens set up with a school PIN
  // receive it from here; without it, PIN set-up is switched off.
  // spaces, line breaks and quotes pasted around it are ignored
  contentKey: /^[0-9a-f]{64}$/i.test(String(env.CONTENT_KEY || '').replace(/[\s"']/g, '')) ? String(env.CONTENT_KEY).replace(/[\s"']/g, '').toLowerCase() : null,
  // why PIN set-up is off, for the status page (never the key itself): 'on', 'CONTENT_KEY is not set', or 'CONTENT_KEY has N characters, it must be 64 (0-9, a-f)'
  contentKeyState: (() => { const raw = String(env.CONTENT_KEY || '').replace(/[\s"']/g, ''); return !raw ? 'CONTENT_KEY is not set on this service' : /^[0-9a-f]{64}$/i.test(raw) ? 'on' : 'CONTENT_KEY has ' + raw.length + ' characters, it must be exactly 64 (0-9 and a-f)'; })(),
  // the first admin login, created only when there are no users yet
  adminEmail: (env.ADMIN_EMAIL || '').trim().toLowerCase() || null,
  adminPassword: env.ADMIN_PASSWORD || null,
  // 'online now' = synced within this many minutes
  onlineMinutes: Number(env.ONLINE_MINUTES) || 15,
  // how long the first request after a cold start may wait for the database connection
  readyWaitMs: env.READY_WAIT_MS !== undefined ? Number(env.READY_WAIT_MS) : 20000,
};

module.exports = config;
