'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const express = require('express');
const { WebSocketServer } = require('ws');
const si = require('systeminformation');

const ROOT = path.join(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env');
const PS = process.platform === 'win32' ? 'powershell.exe' : 'powershell';
const METRICS_WORKER = path.join(__dirname, 'metrics-worker.ps1');
const VOLUME_PS = path.join(__dirname, 'volume.ps1');
const MEDIA_PS = path.join(__dirname, 'media.ps1');

// ---------- .env (chemin absolu : marche quel que soit le dossier de lancement) ----------
require('dotenv').config({ path: ENV_FILE });

const DEV = process.env.DASHBOARD_DEV === '1';
const { isIP } = require('net');

function normalizePin(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim().replace(/^["']|["']$/g, '').trim();
}

function randomPin(digits) {
  const bytes = crypto.randomBytes(digits);
  let n = 0;
  for (const b of bytes) n = n * 10 + (b % 10);
  return String(n).padStart(digits, '0');
}

function isWeakPin(pin) {
  const p = String(pin || '');
  if (!p) return 'PIN manquant';
  if (p === '1234' || p.toLowerCase() === 'admin' || p.toLowerCase() === 'password') return 'PIN par defaut ou trop connu';
  if (p.length < 6) return 'PIN trop court (6 caracteres minimum)';
  if (/^\d+$/.test(p) && p.length < 8) return 'PIN numerique trop court (8 chiffres minimum)';
  return null;
}

const pinFromEnv = Boolean(normalizePin(process.env.PIN));
let PIN = normalizePin(process.env.PIN);
let shellPinFromEnv = Boolean(normalizePin(process.env.SHELL_PIN));
let SHELL_PIN = normalizePin(process.env.SHELL_PIN);

const pinProblem = isWeakPin(PIN);
if (pinProblem) {
  if (!DEV) {
    console.error('[securite] DEMARRAGE BLOQUE : ' + pinProblem + '.');
    console.error('[securite] Definissez PIN dans .env (8 chiffres ou phrase longue) ou relancez avec DASHBOARD_DEV=1 pour un test local uniquement.');
    process.exit(1);
  }
  console.error('[securite] AVERTISSEMENT DEV : ' + pinProblem + ' (mode DASHBOARD_DEV=1).');
}
if (!PIN) {
  if (DEV) {
    PIN = randomPin(8);
    console.log('[dev] PIN genere : ' + PIN + ' (a noter, non commite)');
  } else {
    console.error('[securite] DEMARRAGE BLOQUE : PIN manquant dans .env.');
    process.exit(1);
  }
}
if (!SHELL_PIN) {
  console.error('[securite] SHELL_PIN absent : commandes shell libres, auto-approbation agent et actions destructives desactivees (fail-closed).');
}

const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
if (HOST === '0.0.0.0' || HOST === '::' || HOST === '*') {
  console.error('[securite] ATTENTION : HOST=' + HOST + ' expose le dashboard sur toutes les interfaces.');
  console.error('[securite] Recommandation : HOST=127.0.0.1 en local, ou Tailscale/WireGuard en distant. Si un LAN est exigé, filtrer par firewall et ne pas router vers Internet.');
}

// ---------- config.json ----------
let config = { apps: [], protectedProcesses: [] };
try {
  config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
} catch (e) {
  console.warn('[config] config.json illisible, valeurs par defaut utilisees:', e.message);
}
const protectedProcesses = new Set([
  'system', 'system idle process', 'registry', 'memory compression',
  'csrss.exe', 'winlogon.exe', 'explorer.exe', 'services.exe',
  'lsass.exe', 'smss.exe', 'spoolsv.exe', 'dwm.exe', 'svchost.exe', 'fontdrvhost.exe', 'sihost.exe'
]);
for (const p of config.protectedProcesses || []) protectedProcesses.add(String(p).toLowerCase());

const projects = Array.isArray(config.projects) ? config.projects.map(p => ({
  id: p.id || p.name,
  name: p.name,
  path: p.path,
  startCmd: p.startCmd || 'npm start',
  testCmd: p.testCmd || 'npm test',
  checkCmd: p.checkCmd || 'npm run check',
  default: !!p.default
})) : [];
const defaultProject = projects.find(p => p.default) || projects[0] || null;

// ---------- seuils d'alerte (config.json) ----------
const alertsCfg = config.alerts || {};
const alertForSec = Number(alertsCfg.forSec || 10) * 1000;
const alertSince = {};
let lastAlerts = [];
const ALERT_LABEL = { cpu: 'CPU', ram: 'RAM', gpu: 'GPU', temp: 'Température', disk: 'Disque' };
function evaluateAlerts(snap) {
  const a = alertsCfg;
  const now = Date.now();
  const out = [];
  function check(metric, value, threshold) {
    if (threshold == null || !Number.isFinite(threshold)) return;
    const v = Number(value);
    const over = Number.isFinite(v) && v >= threshold;
    if (over) {
      if (!alertSince[metric]) alertSince[metric] = now;
      out.push({ metric, value: v, threshold, since: alertSince[metric], forSec: alertForSec });
    } else {
      delete alertSince[metric];
    }
  }
  if (snap && snap.cpu != null) check('cpu', snap.cpu.usage, a.cpu);
  if (snap && snap.ram && snap.ram.total) check('ram', (snap.ram.used / snap.ram.total) * 100, a.ram);
  if (snap && snap.gpu && snap.gpu[0] && snap.gpu[0].load != null) check('gpu', snap.gpu[0].load, a.gpu);
  if (snap && snap.cpu && snap.cpu.temp != null) check('temp', snap.cpu.temp, a.temp);
  if (snap && Array.isArray(snap.disks) && snap.disks.length) {
    let maxDisk = 0;
    for (const d of snap.disks) {
      const p = d.usePercent != null ? d.usePercent : (d.size ? (Number(d.used) / Number(d.size)) * 100 : 0);
      if (Number.isFinite(p) && p > maxDisk) maxDisk = p;
    }
    check('disk', maxDisk, a.disk);
  }
  lastAlerts = out;
  return out;
}

function resolveProjectPath(projectId) {
  if (!projectId) {
    const def = defaultProject ? path.resolve(ROOT, defaultProject.path || '.') : ROOT;
    try { if (fs.statSync(def).isDirectory()) return def; } catch (e) { /* fallback ci-dessous */ }
    return ROOT; // le dashboard lui-meme est un cwd utilisable si le projet default est invalide
  }
  const p = projects.find(x => x.id === projectId);
  if (!p) return null;
  const candidate = path.resolve(ROOT, p.path || '.');
  try {
    if (!fs.statSync(candidate).isDirectory()) return null;
  } catch (e) { return null; }
  return candidate;
}

function isProtected(name) {
  const n = String(name || '').toLowerCase();
  return protectedProcesses.has(n);
}

// ---------- journal d'audit (champs sensibles masques) ----------
const AUDIT_DIR = path.join(ROOT, 'logs');
const AUDIT_FILE = path.join(AUDIT_DIR, 'audit.log');
const AUDIT_MAX_SIZE = 1024 * 1024;
const AUDIT_MAX_FILES = 5;
const SECRET_PATTERNS = [
  /\b(bearer\s+)[a-z0-9._\-]{8,}/gi,
  /\b(pin|shellpin|session_?token|token|api_?key|apikey|secret|password|mot\s+de\s+passe)\b\s*[=:]\s*\S+/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g
];
function redactSecret(value) {
  let s = String(value == null ? '' : value);
  for (const re of SECRET_PATTERNS) s = s.replace(re, '$1[redacted]');
  return s;
}
function ensureAuditDir() {
  try { fs.mkdirSync(AUDIT_DIR, { recursive: true }); } catch (e) { /* deja existant */ }
}
function rotateAuditIfNeeded() {
  try {
    const st = fs.statSync(AUDIT_FILE);
    if (st.size < AUDIT_MAX_SIZE) return;
    for (let i = AUDIT_MAX_FILES - 1; i >= 1; i--) {
      const src = AUDIT_FILE + '.' + i;
      const dst = AUDIT_FILE + '.' + (i + 1);
      try { if (fs.existsSync(src)) fs.renameSync(src, dst); } catch (e) {}
    }
    try { fs.renameSync(AUDIT_FILE, AUDIT_FILE + '.1'); } catch (e) {}
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[audit] rotation:', e.message);
  }
}
function clientIp(req) {
  return (req && (req.ip || (req.socket && req.socket.remoteAddress) || '')) || '';
}
function logAudit(action, target, success, req, meta) {
  ensureAuditDir();
  rotateAuditIfNeeded();
  const entry = {
    t: new Date().toISOString(),
    ip: clientIp(req),
    action: String(action || '').slice(0, 100),
    target: redactSecret(target).slice(0, 300),
    ok: success === true
  };
  if (meta) entry.meta = redactSecret(meta).slice(0, 500);
  try { fs.appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n'); } catch (e) { console.error('[audit] ecriture:', e.message); }
}

// ---------- limitation des tentatives (par IP + global) ----------
const attempts = new Map();
const globalFails = { count: 0, firstAt: 0, blockedUntil: 0 };
const GLOBAL_WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_MAX_FAILURES = 100;
const GLOBAL_BLOCK_MS = 5 * 60 * 1000;
function attemptKey(scope, req) {
  return scope + '|' + (req && (req.ip || (req.socket && req.socket.remoteAddress) || ''));
}
function checkAttempt(scope, req, max, windowMs, blockMs) {
  const now = Date.now();
  const key = attemptKey(scope, req);
  let e = attempts.get(key);
  if (!e || now - e.firstAt > windowMs) {
    e = { count: 0, firstAt: now, blockedUntil: 0 };
    attempts.set(key, e);
  }
  if (e.blockedUntil > now) return { blocked: true, retryInSec: Math.ceil((e.blockedUntil - now) / 1000), remaining: 0 };
  e.count += 1;
  if (e.count >= max) {
    e.blockedUntil = now + blockMs;
    e.count = 0;
    e.firstAt = now;
    return { blocked: true, retryInSec: Math.ceil(blockMs / 1000), remaining: 0 };
  }
  return { blocked: false, retryInSec: 0, remaining: max - e.count };
}
function resetAttempt(scope, req) { attempts.delete(attemptKey(scope, req)); }
function checkGlobalAuthGate() {
  const now = Date.now();
  if (globalFails.blockedUntil > now) {
    return { blocked: true, retryInSec: Math.ceil((globalFails.blockedUntil - now) / 1000) };
  }
  if (now - globalFails.firstAt > GLOBAL_WINDOW_MS) {
    globalFails.count = 0;
    globalFails.firstAt = now;
  }
  return { blocked: false, retryInSec: 0 };
}
function noteGlobalAuthFailure() {
  const now = Date.now();
  if (now - globalFails.firstAt > GLOBAL_WINDOW_MS) { globalFails.count = 0; globalFails.firstAt = now; }
  globalFails.count += 1;
  if (globalFails.count >= GLOBAL_MAX_FAILURES) {
    globalFails.blockedUntil = now + GLOBAL_BLOCK_MS;
    globalFails.count = 0;
  }
}
function pruneAttempts() {
  const now = Date.now();
  for (const [k, e] of attempts) {
    if ((e.blockedUntil && e.blockedUntil < now) || now - e.firstAt > GLOBAL_WINDOW_MS) attempts.delete(k);
  }
  if (globalFails.blockedUntil && globalFails.blockedUntil < now) globalFails.blockedUntil = 0;
}
setInterval(pruneAttempts, 60 * 1000).unref();

// ---------- sessions ----------
const sessions = new Map();
const lockedTokens = new Set();
const wsTickets = new Map();
const WS_TICKET_TTL_MS = 15 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [token, exp] of sessions) if (exp <= now) sessions.delete(token);
  // Ne laisse pas un token verrouille ou expire dans lockedTokens : evite toute fuite de memoire
  // et toute reference residuelle a une session invalide.
  for (const token of lockedTokens) if (!sessions.has(token)) lockedTokens.delete(token);
}, 60 * 1000).unref();

// ---------- cache processus (si.processes() est lent : WMI) ----------
let procCache = null;
let procCacheAt = 0;
let procInflight = null;
const PROC_CACHE_TTL_MS = 2000;
async function getProcessesCached() {
  const now = Date.now();
  if (procInflight) return procInflight;
  if (procCache && now - procCacheAt < PROC_CACHE_TTL_MS) return procCache;
  procInflight = (async () => {
    try {
      const pr = await si.processes();
      procCache = pr.list || [];
      procCacheAt = Date.now();
      return procCache;
    } finally {
      procInflight = null;
    }
  })();
  return procInflight;
}

function pinEquals(candidate) {
  if (!PIN) return false;
  const a = crypto.createHash('sha256').update(String(candidate)).digest();
  const b = crypto.createHash('sha256').update(PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

function shellPinEquals(candidate) {
  if (!SHELL_PIN) return false;
  const a = crypto.createHash('sha256').update(String(candidate)).digest();
  const b = crypto.createHash('sha256').update(SHELL_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

function shellPinGate(req, res) {
  if (!SHELL_PIN) {
    res.status(403).json({
      error: 'shell_pin_non_configure',
      message: 'SHELL_PIN n est pas configure. Les commandes shell, l\'auto-approbation et les actions destructives sont desactivees.'
    });
    return false;
  }
  const gate = checkAttempt('shellpin', req, 5, 15 * 60 * 1000, 30 * 1000);
  if (gate.blocked) {
    res.status(429).set('Retry-After', String(gate.retryInSec)).json({
      error: 'shell_pin_bloque',
      retryInSec: gate.retryInSec,
      message: 'Trop de tentatives. Reessayez dans un instant.'
    });
    return false;
  }
  const pin = req.headers['x-shell-pin'] || (req.body && req.body.shellPin);
  if (!pin) {
    res.status(401).json({ error: 'shell_pin_requis', message: 'Le second PIN est requis pour cette action.' });
    return false;
  }
  if (!shellPinEquals(normalizePin(pin))) {
    res.status(401).json({
      error: 'shell_pin_invalide',
      attemptsLeft: gate.remaining,
      message: 'Second PIN incorrect.'
    });
    return false;
  }
  resetAttempt('shellpin', req);
  return true;
}
function requireShellPin(req, res, next) {
  if (!shellPinGate(req, res)) return;
  next();
}

// ---------- app express ----------
const app = express();
app.disable('x-powered-by');

const TRUST_PROXY_RAW = process.env.TRUST_PROXY || '';
let trustProxy = false;
if (TRUST_PROXY_RAW) {
  if (/^\d+$/.test(TRUST_PROXY_RAW)) trustProxy = Math.min(Number(TRUST_PROXY_RAW), 5);
  else if (TRUST_PROXY_RAW === 'loopback') trustProxy = 'loopback';
  else {
    console.error('[securite] TRUST_PROXY invalide. Utilisez un entier 0-5, ou loopback. Ne mettez jamais true.');
    process.exit(1);
  }
}
app.set('trust proxy', trustProxy);

const EXTRA_HOSTS = new Set(String(process.env.ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const MACHINE_HOST = String(os.hostname() || '').toLowerCase();
function hostOnly(host) {
  const h = String(host || '');
  if (h.startsWith('[')) { const end = h.indexOf(']'); return end > 0 ? h.slice(0, end + 1) : h; }
  const i = h.lastIndexOf(':');
  return i > 0 ? h.slice(0, i) : h;
}
function isAllowedHost(req) {
  const host = hostOnly(req.headers.host || '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
  if (isIP(host)) return true;
  if (MACHINE_HOST && host === MACHINE_HOST) return true;
  return EXTRA_HOSTS.has(host);
}
function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // client non-navigateur (curl, script) : le token reste requis
  try { return new URL(origin).host === String(req.headers.host || '').toLowerCase(); }
  catch (e) { return false; }
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "font-src 'self'; connect-src 'self' ws: wss:; media-src 'none'; object-src 'none'; " +
    "base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  if (req.secure || process.env.FORCE_HTTPS === '1') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});
app.use(express.json({ limit: '16kb', strict: true }));
app.use(express.static(path.join(ROOT, 'public'), {
  dotfiles: 'deny',
  setHeaders(res, filePath) {
    if (/\.(html|js|json)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.(css|png|jpe?g|gif|svg|ico|woff2?)$/.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=86400');
    else res.setHeader('Cache-Control', 'no-cache');
  }
}));

function getToken(req) {
  const header = req.headers['x-session-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}
function sessionValid(token) {
  const exp = token ? sessions.get(token) : 0;
  return exp > Date.now() ? exp : 0;
}
function denyAuth(res, token) {
  if (token) { sessions.delete(token); lockedTokens.delete(token); }
  return res.status(401).json({ error: 'non_authentifie', message: 'Session expiree ou PIN change. Reconnectez-vous.' });
}
function requireAuth(req, res, next) {
  const token = getToken(req);
  const exp = sessionValid(token);
  if (!exp) return denyAuth(res, token);
  if (lockedTokens.has(token)) {
    return res.status(423).json({ error: 'session_verrouillee', message: 'Session verrouillee par inactivite. Deverrouillez avec le PIN.' });
  }
  req.authToken = token;
  next();
}
function requireSession(req, res, next, allowLocked) {
  const token = getToken(req);
  const exp = sessionValid(token);
  if (!exp) return denyAuth(res, token);
  if (!allowLocked && lockedTokens.has(token)) {
    return res.status(423).json({ error: 'session_verrouillee', message: 'Session verrouillee par inactivite. Deverrouillez avec le PIN.' });
  }
  req.authToken = token;
  next();
}

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    worker: {
      alive: !!workerProc && workerProc.exitCode === null,
      lastStatsAt: lastStats ? lastStats.ts : null
    },
    config: {
      pinConfigured: Boolean(PIN),
      shellPinConfigured: Boolean(SHELL_PIN),
      screenshot: {
        enabled: Boolean(config.screenshot && config.screenshot.enabled === true),
        requireShellPin: Boolean(config.screenshot && config.screenshot.requireShellPin === true)
      }
    }
  });
});

// ---------- middleware auth + verrouillage (global sur /api) ----------
// Fail-closed : toute route /api non explicitement publique exige une session
// valide. /unlock est autorise meme verrouille (le routeur le traite apres).
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!isAllowedHost(req)) {
    return res.status(403).json({ error: 'host_non_autorise', message: 'Host non autorise.' });
  }
  if (req.path === '/health' || req.path === '/login' || req.path === '/logout') return next();
  if (req.path === '/unlock') {
    const token = getToken(req);
    const exp = sessionValid(token);
    if (!exp) {
      if (token) { sessions.delete(token); lockedTokens.delete(token); }
      return res.status(401).json({ error: 'non_authentifie', message: 'Session expiree ou PIN change. Reconnectez-vous.' });
    }
    req.authToken = token;
    return next();
  }
  if (!['GET', 'HEAD'].includes(req.method) && !isSameOrigin(req)) {
    return res.status(403).json({ error: 'origine_refusee', message: 'Origine differante de l host.' });
  }
  return requireAuth(req, res, next);
});

app.get('/api/me', requireAuth, (req, res) => res.json({
  ok: true,
  hostname: os.hostname(),
  uptimeSec: Math.round(process.uptime()),
  expiresAt: sessions.get(getToken(req)) || null
}));

app.post('/api/login', (req, res) => {
  const now = Date.now();
  const globalGate = checkGlobalAuthGate();
  if (globalGate.blocked) {
    return res.status(429).set('Retry-After', String(globalGate.retryInSec)).json({
      error: 'trop_de_tentatives',
      retryInSec: globalGate.retryInSec,
      message: 'Trop de tentatives globales. Reessayez plus tard.'
    });
  }
  const gate = checkAttempt('login', req, 5, 15 * 60 * 1000, 30 * 1000);
  if (gate.blocked) {
    return res.status(429).set('Retry-After', String(gate.retryInSec)).json({
      error: 'pin_bloque',
      retryInSec: gate.retryInSec,
      message: 'Trop d\'essais. Reessayez dans un instant.'
    });
  }
  if (!PIN) {
    return res.status(503).json({ error: 'pin_non_configure', message: 'PIN non configure. Definissez PIN dans .env et redemarrez.' });
  }
  const raw = req.body ? req.body.pin : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return res.status(400).json({ error: 'pin_requis', message: 'Entrez le PIN.', attemptsLeft: gate.remaining });
  }
  if (pinEquals(normalizePin(raw))) {
    resetAttempt('login', req);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, now + SESSION_TTL_MS);
    logAudit('login', 'ok', true, req);
    return res.json({ ok: true, token, expiresAt: now + SESSION_TTL_MS });
  }
  noteGlobalAuthFailure();
  logAudit('login', 'echec', false, req);
  return res.status(401).json({
    error: 'pin_invalide',
    attemptsLeft: gate.remaining,
    message: gate.remaining > 0
      ? 'PIN incorrect (' + gate.remaining + ' essai(s) restant(s) avant blocage).'
      : 'Trop d\'essais.'
  });
});

app.post('/api/logout', (req, res) => {
  const token = getToken(req);
  if (token) {
    sessions.delete(token);
    lockedTokens.delete(token);
    for (const ws of wsClients) {
      if (ws.token === token) { try { ws.close(1008, 'session_terminee'); } catch (e) { /* deja ferme */ } }
    }
  }
  logAudit('logout', 'ok', true, req);
  res.json({ ok: true });
});

app.post('/api/lock', requireAuth, (req, res) => {
  const token = req.authToken;
  lockedTokens.add(token);
  logAudit('session_lock', 'ok', true, req);
  for (const ws of wsClients) {
    if (ws.token === token) { try { ws.close(1008, 'session_verrouillee'); } catch (e) {} }
  }
  res.json({ ok: true, locked: true });
});

app.post('/api/unlock', (req, res, next) => requireSession(req, res, next, true), (req, res) => {
  const token = req.authToken;
  if (!PIN) return res.status(503).json({ error: 'pin_non_configure', message: 'PIN non configure.' });
  const gate = checkAttempt('unlock', req, 5, 15 * 60 * 1000, 30 * 1000);
  if (gate.blocked) {
    return res.status(429).set('Retry-After', String(gate.retryInSec)).json({
      error: 'pin_bloque',
      retryInSec: gate.retryInSec,
      message: 'Trop d\'essais. Reessayez dans un instant.'
    });
  }
  const pin = req.body ? req.body.pin : undefined;
  if (pin === undefined || pin === null || String(pin).trim() === '') {
    return res.status(400).json({ error: 'pin_requis', message: 'Entrez le PIN.', attemptsLeft: gate.remaining });
  }
  if (pinEquals(normalizePin(pin))) {
    resetAttempt('unlock', req);
    lockedTokens.delete(token);
    logAudit('session_unlock', 'ok', true, req);
    return res.json({ ok: true, unlocked: true });
  }
  noteGlobalAuthFailure();
  logAudit('session_unlock', 'echec', false, req);
  return res.status(401).json({
    error: 'pin_invalide',
    attemptsLeft: gate.remaining,
    message: gate.remaining > 0
      ? 'PIN incorrect (' + gate.remaining + ' essai(s) restant(s) avant blocage).'
      : 'Trop d\'essais.'
  });
});

// Ticket WebSocket a usage unique, court duree : le token de session ne circule
// pas dans l URL (historique / logs d acces).
setInterval(() => {
  const now = Date.now();
  for (const [t, e] of wsTickets) if (e.exp <= now) wsTickets.delete(t);
}, 30 * 1000).unref();

app.post('/api/ws/ticket', requireAuth, (req, res) => {
  const token = req.authToken;
  if (lockedTokens.has(token)) {
    return res.status(423).json({ error: 'session_verrouillee', message: 'Session verrouillee.' });
  }
  const gate = checkAttempt('wsticket', req, 60, 60 * 1000, 60 * 1000);
  if (gate.blocked) {
    return res.status(429).set('Retry-After', String(gate.retryInSec)).json({ error: 'trop_de_tickets', retryInSec: gate.retryInSec });
  }
  const ticket = crypto.randomBytes(32).toString('hex');
  wsTickets.set(ticket, { token, exp: Date.now() + WS_TICKET_TTL_MS, ip: req.ip });
  res.json({ ok: true, ticket, expiresInSec: WS_TICKET_TTL_MS / 1000 });
});

// ---------- helpers process ----------
function execFileAsync(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, Object.assign({ timeout: 15000, windowsHide: true }, opts || {}), (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err); }
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
function runPowerShellScript(file, args) {
  return execFileAsync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file].concat(args || []), { timeout: 20000 })
    .then(r => r.stdout.trim());
}

// ---------- metriques : worker PowerShell persistant + cache statique ----------
let workerProc = null;
let workerRestartTimer = null;
let shuttingDown = false;
let lastStats = null;
let firstStatsAt = null;
let staticVersion = 0;

// ---------- historique échantillonné (mémoire) ----------
const HISTORY_RAW_MAX = 3600;   // 1 point/seconde pendant 1 h
const HISTORY_MIN_MAX = 1440;   // 1 point/minute pendant 24 h
let historyRaw = [];
let historyMin = [];
let lastMinKey = '';
function historyPushRaw(dyn) {
  const totalRam = os.totalmem();
  const usedRam = Math.max(0, totalRam - Math.round((dyn.availMB || 0) * 1024 * 1024));
  const net = Array.isArray(dyn.net) ? dyn.net : [];
  let down = 0, up = 0;
  for (const n of net) { down += Number(n.rx) || 0; up += Number(n.tx) || 0; }
  const gpuLoad = (lastStats && lastStats.gpu && lastStats.gpu[0] && lastStats.gpu[0].load != null) ? lastStats.gpu[0].load : null;
  historyRaw.push({ t: dyn.ts || Date.now(), cpu: dyn.cpu, ram: totalRam ? (usedRam / totalRam) * 100 : null, gpu: gpuLoad, up, down });
  while (historyRaw.length > HISTORY_RAW_MAX) historyRaw.shift();
}
function historyAggregateMinute() {
  const key = Math.floor(Date.now() / 60000);
  if (key === lastMinKey) return;
  lastMinKey = key;
  const start = key * 60000;
  const window = historyRaw.filter(p => p.t >= start && p.t < start + 60000);
  if (!window.length) return;
  const avg = (arr) => { const v = arr.filter(n => n != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  historyMin.push({ t: start, cpu: avg(window.map(p => p.cpu)), ram: avg(window.map(p => p.ram)), gpu: avg(window.map(p => p.gpu)), up: avg(window.map(p => p.up)), down: avg(window.map(p => p.down)) });
  while (historyMin.length > HISTORY_MIN_MAX) historyMin.shift();
}
function historyPoints(period) {
  let src;
  if (period === '24h') src = historyMin.slice();
  else { const max = period === '1h' ? 3600 : 600; src = historyRaw.slice(-max); }
  return src.map(p => ({ t: new Date(p.t).toLocaleTimeString('fr-FR', { hour12: false }), cpu: p.cpu, ram: p.ram, gpu: p.gpu, up: p.up, down: p.down }));
}
const staticInfo = {
  cpuName: '', cpuCores: os.cpus().length, cpuSpeedMax: null,
  hostname: os.hostname(), osLabel: '',
  disks: [], gpu: [], cpuTemp: null
};

function composeSnapshot(dyn) {
  const totalRam = os.totalmem();
  const available = Math.max(0, Math.round((dyn.availMB || 0) * 1024 * 1024));
  const usedRam = Math.max(0, totalRam - available);
  return {
    type: 'stats',
    ts: dyn.ts || Date.now(),
    cpu: {
      usage: dyn.cpu,
      perCore: dyn.perCore,
      temp: staticInfo.cpuTemp,
      name: staticInfo.cpuName || null,
      cores: staticInfo.cpuCores,
      speedMax: staticInfo.cpuSpeedMax
    },
    ram: {
      used: usedRam,
      total: totalRam,
      available,
      percent: totalRam ? (usedRam / totalRam) * 100 : 0
    },
    gpu: staticInfo.gpu,
    net: dyn.net,
    disks: staticInfo.disks,
    hostname: staticInfo.hostname,
    uptimeSec: Math.round(process.uptime()),
    staticVersion
  };
}

function composeDynSnapshot(dyn) {
  const totalRam = os.totalmem();
  const available = Math.max(0, Math.round((dyn.availMB || 0) * 1024 * 1024));
  const usedRam = Math.max(0, totalRam - available);
  return {
    type: 'stats',
    ts: dyn.ts || Date.now(),
    cpu: { usage: dyn.cpu, perCore: dyn.perCore, temp: staticInfo.cpuTemp },
    ram: { used: usedRam, total: totalRam, available, percent: totalRam ? (usedRam / totalRam) * 100 : 0 },
    net: dyn.net,
    uptimeSec: Math.round(process.uptime()),
    staticVersion
  };
}

function broadcastStatic() {
  const msg = {
    type: 'static',
    staticVersion,
    cpu: {
      name: staticInfo.cpuName || null,
      cores: staticInfo.cpuCores,
      speedMax: staticInfo.cpuSpeedMax,
      temp: staticInfo.cpuTemp
    },
    gpu: staticInfo.gpu,
    disks: staticInfo.disks,
    hostname: staticInfo.hostname,
    osLabel: staticInfo.osLabel
  };
  const msgStr = JSON.stringify(msg);
  for (const ws of wsClients) {
    if (ws.readyState === 1) ws.send(msgStr);
  }
}

function handleWorkerLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  let dyn;
  try { dyn = JSON.parse(trimmed); } catch (e) { return; }
  if (typeof dyn.cpu !== 'number') return;
  if (!firstStatsAt) {
    firstStatsAt = Date.now();
    console.log('[metrics] premieres stats reelles recues après ' + (firstStatsAt - process._startTime ? firstStatsAt - process._startTime : 0) + ' ms');
    refreshStaticInfo().catch(() => {});
  }
  const net = (Array.isArray(dyn.net) ? dyn.net : []).map(n => ({
    iface: String(n.name || 'reseau'),
    rxSec: Number(n.rx) || 0,
    txSec: Number(n.tx) || 0
  }));
  historyPushRaw(dyn);
  historyAggregateMinute();
  lastStats = composeSnapshot({
    ts: dyn.ts,
    cpu: dyn.cpu,
    perCore: Array.isArray(dyn.perCore) ? dyn.perCore : [],
    availMB: dyn.availMB,
    net
  });
  lastStats.alerts = evaluateAlerts(lastStats);
  const dynSnap = composeDynSnapshot({
    ts: dyn.ts,
    cpu: dyn.cpu,
    perCore: Array.isArray(dyn.perCore) ? dyn.perCore : [],
    availMB: dyn.availMB,
    net
  });
  dynSnap.alerts = lastAlerts;
  broadcast(dynSnap);
}

function startWorker() {
  if (shuttingDown || workerProc) return;
  workerProc = spawn(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', METRICS_WORKER], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  let buffer = '';
  workerProc.stdout.setEncoding('utf8');
  workerProc.stdout.on('data', chunk => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      handleWorkerLine(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
    }
  });
  workerProc.stderr.setEncoding('utf8');
  workerProc.stderr.on('data', chunk => {
    const msg = String(chunk).trim();
    if (msg) console.error('[worker]', msg.slice(0, 300));
  });
  workerProc.on('error', err => console.error('[worker] erreur de lancement:', err.message));
  workerProc.on('exit', (code, signal) => {
    workerProc = null;
    if (!shuttingDown) {
      console.error('[worker] termine (code ' + code + ' ' + (signal || '') + '), redemarrage dans 2s.');
      workerRestartTimer = setTimeout(startWorker, 2000);
    }
  });
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout ' + ms + 'ms')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function getCpuTempViaPowerShell() {
  try {
    const r = await execFileAsync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      '$t=Get-CimInstance -Namespace root/wmi -ClassName MsaCpuThermalZoneInformation -ErrorAction SilentlyContinue; if($t){ [math]::Round(($t.CurrentTemperature | Measure-Object -Average).Average/10-273.15,1) } else { "null" }'],
    { timeout: 8000 });
    const v = parseFloat(String(r.stdout).trim());
    return isNaN(v) ? null : v;
  } catch (e) { return null; }
}

async function getCpuTempViaOpenHardwareMonitor() {
  try {
    const r = await execFileAsync(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
      '$s=Get-CimInstance -Namespace root/OpenHardwareMonitor -Class Sensor -ErrorAction SilentlyContinue | Where-Object { $_.SensorType -eq 0 -and $_.Name -like \'CPU Package\' } | Select-Object -First 1 -ExpandProperty Value; if($s){ [math]::Round($s,1) } else { "null" }'],
    { timeout: 8000 });
    const v = parseFloat(String(r.stdout).trim());
    return isNaN(v) ? null : v;
  } catch (e) { return null; }
}

async function refreshStaticInfo() {
  const prev = { cpuName: staticInfo.cpuName, cpuCores: staticInfo.cpuCores, cpuSpeedMax: staticInfo.cpuSpeedMax, hostname: staticInfo.hostname, osLabel: staticInfo.osLabel, disks: staticInfo.disks, cpuTemp: staticInfo.cpuTemp };
  const [cpuR, osR, fsR, tempR] = await Promise.allSettled([
    si.cpu(), si.osInfo(), si.fsSize(), withTimeout(si.cpuTemperature(), 5000)
  ]);
  let changed = false;
  if (cpuR.status === 'fulfilled') {
    staticInfo.cpuName = cpuR.value.brand || '';
    staticInfo.cpuCores = cpuR.value.cores || staticInfo.cpuCores;
    staticInfo.cpuSpeedMax = cpuR.value.speedMax || cpuR.value.speed || null;
  }
  if (osR.status === 'fulfilled') {
    staticInfo.hostname = osR.value.hostname || staticInfo.hostname;
    staticInfo.osLabel = [osR.value.distro, osR.value.release].filter(Boolean).join(' ');
  }
  if (fsR.status === 'fulfilled') {
    const nextDisks = fsR.value.map(d => ({
      device: d.mount || d.fs,
      type: d.type || '',
      fs: d.fs || '',
      size: d.size || 0,
      used: d.used || 0,
      free: d.available || 0,
      usePercent: d.use != null ? d.use : (d.size ? (d.used / d.size) * 100 : null)
    }));
    if (JSON.stringify(nextDisks) !== JSON.stringify(prev.disks)) changed = true;
    staticInfo.disks = nextDisks;
  }
  if (tempR.status === 'fulfilled') {
    const t = tempR.value;
    staticInfo.cpuTemp = t.max != null ? t.max : (t.main != null ? t.main : null);
  }
  if (staticInfo.cpuTemp == null) {
    staticInfo.cpuTemp = await getCpuTempViaPowerShell();
  }
  if (staticInfo.cpuTemp == null) {
    staticInfo.cpuTemp = await getCpuTempViaOpenHardwareMonitor();
  }
  const cur = { cpuName: staticInfo.cpuName, cpuCores: staticInfo.cpuCores, cpuSpeedMax: staticInfo.cpuSpeedMax, hostname: staticInfo.hostname, osLabel: staticInfo.osLabel, disks: staticInfo.disks, cpuTemp: staticInfo.cpuTemp };
  if (JSON.stringify(cur) !== JSON.stringify(prev)) changed = true;
  if (changed) {
    staticVersion += 1;
    broadcastStatic();
  }
  if (lastStats) lastStats = composeSnapshot({ ts: lastStats.ts, cpu: lastStats.cpu.usage, perCore: lastStats.cpu.perCore, availMB: lastStats.ram.available / 1024 / 1024, net: lastStats.net.map(n => ({ name: n.iface, rx: n.rxSec, tx: n.txSec })) });
}

async function refreshGpu() {
  let changed = false;
  try {
    const g = await si.graphics();
    const controllers = (g && g.controllers) || [];
    const nextGpu = controllers.map(c => ({
      model: c.model || c.name || 'GPU',
      vendor: c.vendor || '',
      vramTotal: c.memoryTotal != null ? c.memoryTotal * 1024 * 1024 : (c.vram != null ? c.vram * 1024 * 1024 : null),
      vramUsed: c.memoryUsed != null ? c.memoryUsed * 1024 * 1024 : null,
      load: c.utilizationGpu != null ? c.utilizationGpu : null,
      temp: c.temperatureGpu != null ? c.temperatureGpu : null
    }));
    if (JSON.stringify(nextGpu) !== JSON.stringify(staticInfo.gpu)) changed = true;
    staticInfo.gpu = nextGpu;
  } catch (e) { /* GPU indisponible sur cette machine : liste vide affichee proprement */ }
  if (changed) {
    staticVersion += 1;
    broadcastStatic();
  }
  if (lastStats) lastStats.gpu = staticInfo.gpu;
}

function getSnapshot() {
  if (lastStats) return lastStats;
  const cpus = os.cpus() || [];
  const freeMB = Math.floor((os.freemem() || 0) / 1024 / 1024);
  return composeSnapshot({ ts: Date.now(), cpu: 0, perCore: cpus.map(() => 0), availMB: Math.max(0, freeMB), net: [] });
}

app.get('/api/monitoring', requireAuth, (req, res) => {
  res.json(getSnapshot());
});

app.get('/api/monitoring/history', requireAuth, (req, res) => {
  const period = String(req.query.period || '10m');
  if (period !== '10m' && period !== '1h' && period !== '24h') return res.status(400).json({ error: 'periode_inconnue', message: 'Période inconnue : ' + period });
  res.json({ period, points: historyPoints(period) });
});

// ---------- processus ----------
app.get('/api/processes', requireAuth, async (req, res) => {
  try {
    const list = await getProcessesCached();
    const grouped = new Map();
    for (const p of list) {
      const name = p.name || 'inconnu';
      if (name.toLowerCase() === 'system idle process') continue;
      const key = name.toLowerCase();
      let g = grouped.get(key);
      if (!g) {
        g = { name, pid: p.pid, pids: [], count: 0, cpu: 0, memBytes: 0, memPercent: 0 };
        grouped.set(key, g);
      }
      g.count += 1;
      g.pids.push(p.pid);
      g.cpu += Number(p.cpu) || 0;
      g.memPercent += Number(p.mem) || 0;
      const kb = Number(p.memRss) || Number(p.memVsz) || 0;
      g.memBytes += kb * 1024;
    }
    const out = Array.from(grouped.values())
      .map(g => Object.assign(g, { protected: isProtected(g.name) }))
      .sort((a, b) => b.cpu - a.cpu);
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: 'processus_indisponibles', message: e.message });
  }
});

app.post('/api/process/kill', requireAuth, async (req, res) => {
  const body = req.body || {};
  let pids = [];
  if (Array.isArray(body.pids)) pids = body.pids.slice();
  else if (body.pid !== undefined) pids = [body.pid];
  pids = Array.from(new Set(pids.filter(p => Number.isInteger(p) && p > 0))).slice(0, 50);
  if (!pids.length) return res.status(400).json({ error: 'pid_invalide', message: 'Aucun PID valide.' });
  const force = body.force === true;
  // Le second PIN est requis pour les kills force ou en lot (impact et rejeu).
  if (force || pids.length > 1) {
    if (!shellPinGate(req, res)) return;
  }
  let list = [];
  try { list = await getProcessesCached(); } catch (e) { /* on tente quand meme taskkill */ }
  const byPid = new Map(list.map(p => [p.pid, p]));
  const results = await Promise.all(pids.map(async pid => {
    const proc = byPid.get(pid);
    if (proc && isProtected(proc.name)) return { pid, ok: false, error: 'processus_protege' };
    if (pid <= 4) return { pid, ok: false, error: 'processus_protege' };
    try {
      const args = ['/PID', String(pid)];
      if (force) args.push('/F');
      await execFileAsync('taskkill.exe', args, { timeout: 10000 });
      return { pid, ok: true };
    } catch (e) {
      return { pid, ok: false, error: 'echec_taskkill' };
    }
  }));
  const killed = results.filter(r => r.ok).map(r => r.pid);
  const failed = results.filter(r => !r.ok);
  logAudit('process_kill', killed.join(',') || 'aucun', killed.length > 0, req, 'force=' + force);
  if (!killed.length) {
    const allProtected = failed.every(f => f.error === 'processus_protege');
    return res.status(allProtected ? 403 : 500).json({ error: allProtected ? 'processus_protege' : 'echec_taskkill', killed, failed, message: 'Aucun processus ferme.' });
  }
  res.json({ ok: true, killed, failed });
});

// ---------- media / volume ----------
// Touches multimedia via SMTC (media.ps1) : controle session Windows active.
// SendKeys envoyait le caractere Unicode a la fenetre active, sans effet.
const MEDIA_ACTIONS = new Set(['get', 'playpause', 'pause', 'next', 'prev', 'volup', 'voldown', 'mute']);

// Cache volume (CoreAudio) pour eviter de relancer PowerShell a chaque requete.
let volumeCache = null;
let volumeCacheAt = 0;
const VOLUME_CACHE_TTL_MS = 2000;
let lastScreenshotAt = 0;
async function getVolumeCached() {
  const now = Date.now();
  if (volumeCache && now - volumeCacheAt < VOLUME_CACHE_TTL_MS) return volumeCache;
  const out = await runPowerShellScript(VOLUME_PS, ['-Action', 'get']);
  volumeCache = JSON.parse(out);
  volumeCacheAt = now;
  return volumeCache;
}
async function setVolumeCached(value) {
  const out = await runPowerShellScript(VOLUME_PS, ['-Action', 'set', '-Value', String(value)]);
  volumeCache = JSON.parse(out);
  volumeCacheAt = Date.now();
  return volumeCache;
}
async function toggleMuteCached() {
  const out = await runPowerShellScript(VOLUME_PS, ['-Action', 'toggle-mute']);
  volumeCache = JSON.parse(out);
  volumeCacheAt = Date.now();
  return volumeCache;
}

app.post('/api/media', requireAuth, async (req, res) => {
  const { action, value } = req.body || {};
  try {
    if (action === 'setvol') {
      const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
      const data = await setVolumeCached(v);
      return res.json(Object.assign({ ok: true }, data));
    }
    if (action === 'getvol') {
      const data = await getVolumeCached();
      return res.json(Object.assign({ ok: true }, data));
    }
    if (action === 'mute' || action === 'toggle-mute' || action === 'unmute') {
      const data = action === 'unmute'
        ? await runPowerShellScript(VOLUME_PS, ['-Action', 'unmute']).then(r => JSON.parse(r))
        : await toggleMuteCached();
      return res.json(Object.assign({ ok: true }, data));
    }
    if (!MEDIA_ACTIONS.has(action)) return res.status(400).json({ error: 'action_inconnue', message: 'Action media inconnue.' });
    const out = await runPowerShellScript(MEDIA_PS, ['-Action', action]);
    const data = JSON.parse(out || 'null');
    // Pas de session SMTC (aucun lecteur actif) : ce n'est pas une erreur serveur.
    if (!data || (data.ok === false && data.error === 'no_session')) return res.json({ ok: false, error: 'no_session' });
    // media.ps1 renvoie ok:false seulement en cas d'echec ; les actions reussies renvoient l'etat sans champ ok.
    if (data.ok === false) return res.status(500).json({ error: 'echec_media', message: data.error || 'Echec action media' });
    // On renvoie aussi titre / artiste / album / pochette pour l'affichage.
        res.json({ ok: true, status: data.status, controls: data.controls, title: data.title || '', artist: data.artist || '', album: data.album || '', thumbnail: data.thumbnail || '', volume: data.volume, muted: data.muted });
  } catch (e) {
    res.status(500).json({ error: 'echec_media', message: 'Echec de l\'action media.' });
  }
});

// ---------- actions systeme ----------
const SYSTEM_ACTIONS = {
  lock: ['rundll32.exe', ['user32.dll,LockWorkStation']],
  sleep: ['rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0']],
  shutdown: ['shutdown.exe', ['/s', '/t', '30']],
  restart: ['shutdown.exe', ['/r', '/t', '30']],
  abort: ['shutdown.exe', ['/a']]
};
app.post('/api/action', requireAuth, async (req, res) => {
  const { action } = req.body || {};
  const def = SYSTEM_ACTIONS[action];
  if (!def) return res.status(400).json({ error: 'action_inconnue', message: 'Action inconnue.' });
  // Actions destructives / verrouillage : second PIN obligatoire.
  // 'abort' reste accessible avec le PIN de base (annulation, pas d'impact nouveau).
  if (action !== 'abort' && !shellPinGate(req, res)) return;
  try {
    await execFileAsync(def[0], def[1], { timeout: 10000 });
    logAudit('action_' + action, action, true, req);
    res.json({ ok: true });
  } catch (e) {
    logAudit('action_' + action, action, false, req, e.message);
    res.status(500).json({ error: 'echec_action', message: 'Echec de l\'action systeme.' });
  }
});

// ---------- applications ----------
app.get('/api/apps', requireAuth, (req, res) => {
  res.json(config.apps || []);
});

app.post('/api/apps/launch', requireAuth, (req, res) => {
  const { command } = req.body || {};
  const item = (config.apps || []).find(a => a.command === command);
  if (!item) return res.status(404).json({ error: 'app_inconnue', message: 'Application inconnue.' });
  try {
    const child = spawn(item.command, [], { detached: true, stdio: 'ignore', shell: false, windowsHide: false });
    child.on('error', err => console.error('[apps] lancement:', err.message));
    child.unref();
    logAudit('app_launch', item.command, true, req, 'name=' + item.name);
    res.json({ ok: true });
  } catch (e) {
    logAudit('app_launch', item.command, false, req, 'name=' + item.name + ' err=' + e.message);
    res.status(500).json({ error: 'echec_lancement', message: 'Echec du lancement.' });
  }
});

const SCREENSHOT_PS = path.join(__dirname, 'screenshot.ps1');
const SCREENSHOT_INTERVAL_MS = 5000;
let screenshotInFlight = false;

// ---------- capture d'ecran ----------
// Asynchrone + mutex : aucun empilement de powershell.exe. Le second PIN est
// optionnel (config.screenshot.requireShellPin), l'authentification de base
// est toujours exigee par requireAuth.
app.post('/api/screenshot', requireAuth, async (req, res) => {
  if (!config.screenshot || config.screenshot.enabled !== true) {
    return res.status(403).json({ error: 'screenshot_desactive', message: 'La capture decran est desactivee dans la configuration.' });
  }
  if (config.screenshot.requireShellPin === true && !shellPinGate(req, res)) return;
  if (screenshotInFlight) {
    return res.status(429).set('Retry-After', '5').json({ error: 'capture_en_cours', message: 'Une capture est deja en cours.' });
  }
  const now = Date.now();
  if (now - lastScreenshotAt < SCREENSHOT_INTERVAL_MS) {
    return res.status(429).set('Retry-After', String(Math.ceil((SCREENSHOT_INTERVAL_MS - (now - lastScreenshotAt)) / 1000))).json({ error: 'trop_de_captures', message: 'Une capture par 5 secondes maximum.' });
  }
  screenshotInFlight = true;
  lastScreenshotAt = now;
  try {
    const b64 = await runPowerShellScript(SCREENSHOT_PS, []);
    if (!b64) {
      logAudit('screenshot', 'principal', false, req, 'image_vide');
      return res.status(500).json({ error: 'echec_capture', message: 'Capture d\'ecran vide.' });
    }
    logAudit('screenshot', 'principal', true, req);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, image: 'data:image/png;base64,' + b64 });
  } catch (e) {
    logAudit('screenshot', 'principal', false, req, 'echec_capture');
    res.status(500).json({ error: 'echec_capture', message: 'Echec de la capture d\'ecran.' });
  } finally {
    screenshotInFlight = false;
  }
});

// ---------- Kilo distant : prompts (kilo run) + commandes shell en taches async ----------
// Toute tache tourne dans un processus enfant PowerShell, sortie capturee en
// memoire (plafonnee), consultable depuis l'onglet Kilo, arretable a tout moment.
// Acces protege par le PIN comme le reste : qui a le PIN a le shell complet du PC.
const jobs = new Map();
const JOB_OUTPUT_CAP = 300000;
const JOB_KEEP_FINISHED = 30;
let kiloStatusCache = null;

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
}
function appendJobOutput(job, chunk) {
  job.output += stripAnsi(String(chunk));
  if (job.output.length > JOB_OUTPUT_CAP) job.output = job.output.slice(-JOB_OUTPUT_CAP);
}
function pruneJobs() {
  const now = Date.now();
  const finished = Array.from(jobs.values())
    .filter(j => j.status !== 'running')
    .sort((a, b) => b.startedAt - a.startedAt);
  finished.slice(JOB_KEEP_FINISHED).forEach(j => jobs.delete(j.id));
  for (const j of finished) {
    if (now - (j.endedAt || j.startedAt) > 60 * 60 * 1000) jobs.delete(j.id);
  }
}
setInterval(pruneJobs, 5 * 60 * 1000).unref();

function killJobTree(job) {
  if (!job.proc || job.proc.pid == null) return Promise.resolve();
  return execFileAsync('taskkill.exe', ['/PID', String(job.proc.pid), '/T', '/F'], { timeout: 10000 })
    .catch(() => { try { job.proc.kill(); } catch (e) { /* déjà terminé */ } });
}

function startJob(type, label, spawnFn, timeoutMs) {
  pruneJobs();
  const id = crypto.randomBytes(6).toString('hex');
  const job = {
    id, type, label, status: 'running',
    startedAt: Date.now(), endedAt: null, exitCode: null,
    output: '', proc: null, timeoutTimer: null, stopRequested: false
  };
  jobs.set(id, job);
  let child;
  try {
    child = spawnFn(job);
  } catch (e) {
    job.status = 'error';
    job.endedAt = Date.now();
    appendJobOutput(job, '[echec de lancement] ' + e.message + '\n');
    return job;
  }
  job.proc = child;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => appendJobOutput(job, c));
  child.stderr.on('data', c => appendJobOutput(job, c));
  child.on('error', err => appendJobOutput(job, '\n[erreur] ' + err.message + '\n'));
  child.on('exit', (code, signal) => {
    if (job.timeoutTimer) { clearTimeout(job.timeoutTimer); job.timeoutTimer = null; }
    job.endedAt = Date.now();
    job.exitCode = typeof code === 'number' ? code : null;
    job.proc = null;
    if (job.stopRequested) job.status = 'stopped';
    else if (signal) job.status = 'error';
    else job.status = code === 0 ? 'done' : 'error';
  });
  if (timeoutMs && timeoutMs > 0) {
    job.timeoutTimer = setTimeout(() => {
      if (job.status === 'running') {
        job.stopRequested = true;
        appendJobOutput(job, '\n[delai depasse, arret de la tache]\n');
        killJobTree(job);
      }
    }, timeoutMs);
    if (job.timeoutTimer.unref) job.timeoutTimer.unref();
  }
  return job;
}

async function checkKiloCli() {
  const now = Date.now();
  if (kiloStatusCache && now - kiloStatusCache.at < 60000) return kiloStatusCache;
  let installed = false;
  let version = null;
  const appdata = process.env.APPDATA || '';
  const candidates = appdata
    ? [path.join(appdata, 'npm', 'kilo.cmd'), path.join(appdata, 'npm', 'kilo.ps1')]
    : [];
  installed = candidates.some(p => { try { return fs.existsSync(p); } catch (e) { return false; } });
  if (!installed) {
    try {
      await execFileAsync(PS, ['-NoProfile', '-Command', 'Get-Command kilo -ErrorAction Stop | Out-Null'], { timeout: 8000 });
      installed = true;
    } catch (e) { /* CLI absente */ }
  }
  if (installed) {
    try {
      const r = await execFileAsync(PS, ['-NoProfile', '-Command', 'kilo --version'], { timeout: 10000 });
      const m = (r.stdout + '\n' + r.stderr).match(/\b\d+\.\d+\.\d+\b/);
      if (m) version = m[0];
    } catch (e) {
      const m = ((e.stdout || '') + '\n' + (e.stderr || '')).match(/\b\d+\.\d+\.\d+\b/);
      if (m) version = m[0];
    }
  }
  kiloStatusCache = { at: now, installed, version };
  return kiloStatusCache;
}

function jobView(job, full) {
  return {
    id: job.id, type: job.type, label: job.label, status: job.status,
    startedAt: job.startedAt, endedAt: job.endedAt, exitCode: job.exitCode,
    output: full ? job.output : job.output.slice(-20000)
  };
}

app.get('/api/kilo/status', requireAuth, async (req, res) => {
  const s = await checkKiloCli();
  res.json({ ok: true, installed: s.installed, version: s.version });
});

function startKiloPromptJob(prompt, auto, continueSession) {
  return startJob('prompt', prompt.split('\n')[0].slice(0, 120), () => {
    // Le prompt passe par une variable d'environnement : aucun risque de
    // casse de quoting PowerShell, quel que soit son contenu.
    const parts = ['kilo', 'run', '--log-level', 'ERROR'];
    if (auto) parts.push('--auto');
    if (continueSession) parts.push('-c');
    parts.push('$env:KILO_DASH_PROMPT');
    return spawn(PS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', parts.join(' ')], {
      cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { KILO_DASH_PROMPT: prompt })
    });
  }, 0);
}

app.post('/api/kilo/prompt', requireAuth, requireShellPin, (req, res) => {
  const body = req.body || {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'prompt_requis', message: 'Écrivez un prompt pour Kilo.' });
  if (prompt.length > 8000) return res.status(400).json({ error: 'prompt_trop_long', message: 'Prompt trop long (8000 caractères max).' });
  const auto = body.auto === true;
  const continueSession = body.continueSession !== false;
  const job = startKiloPromptJob(prompt, auto, continueSession);
  logAudit('agent_prompt', 'kilo', true, req, 'auto=' + auto + ' continue=' + continueSession);
  console.log('[kilo] prompt accepte, tache ' + job.id + (auto ? ' (auto-approve)' : '') + (continueSession ? ' (suite de session)' : ' (nouvelle session)'));
  res.status(202).json({ ok: true, id: job.id });
});

app.post('/api/kilo/command', requireAuth, requireShellPin, (req, res) => {
  const body = req.body || {};
  const command = String(body.command || '').trim();
  if (!command) return res.status(400).json({ error: 'commande_requise', message: 'Écrivez une commande à exécuter.' });
  if (command.length > 4000) return res.status(400).json({ error: 'commande_trop_longue', message: 'Commande trop longue (4000 caractères max).' });
  let timeoutSec = Number(body.timeoutSec);
  if (!Number.isFinite(timeoutSec)) timeoutSec = 300;
  timeoutSec = Math.max(0, Math.min(3600, Math.round(timeoutSec)));
  const cwd = resolveProjectPath(body.projectId);
  if (!cwd) return res.status(400).json({ error: 'projet_invalide', message: 'Projet introuvable ou chemin invalide.' });
  const job = startJob('command', command.slice(0, 200), () => spawn(
    PS,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  ), timeoutSec > 0 ? timeoutSec * 1000 : 0);
  logAudit('kilo_command', command, true, req, 'project=' + (body.projectId || 'default') + ' timeout=' + timeoutSec);
  console.log('[kilo] commande acceptee, tache ' + job.id + ' dans ' + cwd + ' (' + timeoutSec + 's)');
  res.status(202).json({ ok: true, id: job.id });
});

app.get('/api/projects', requireAuth, (req, res) => {
  res.json({ projects, default: defaultProject ? defaultProject.id : null });
});

app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    theme: config.theme || {},
    ui: config.ui || {},
    inactivityLockMinutes: Number(config.inactivityLockMinutes || 0),
    shellPinConfigured: Boolean(SHELL_PIN),
    screenshot: {
      enabled: Boolean(config.screenshot && config.screenshot.enabled === true),
      requireShellPin: Boolean(config.screenshot && config.screenshot.requireShellPin === true)
    }
  });
});

app.get('/api/audit', requireAuth, (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit || '50', 10), 1), 500);
  let entries = [];
  try {
    if (fs.existsSync(AUDIT_FILE)) {
      const content = fs.readFileSync(AUDIT_FILE, 'utf8');
      entries = content.split('\n').filter(Boolean).map(function (l) {
        try { return JSON.parse(l); } catch (e) { return null; }
      }).filter(Boolean);
    }
  } catch (e) { /* lecture impossible : tableau vide */ }
  entries = entries.map(e => ({
    t: e.t,
    ip: e.ip,
    action: e.action,
    target: redactSecret(e.target).slice(0, 300),
    ok: e.ok === true,
    meta: e.meta ? redactSecret(e.meta).slice(0, 500) : undefined
  }));
  res.json({ ok: true, entries: entries.slice(-limit), total: entries.length });
});

app.get('/api/kilo/jobs', requireAuth, (req, res) => {
  const list = Array.from(jobs.values())
    .sort((a, b) => b.startedAt - a.startedAt)
    .map(j => jobView(j, false));
  res.json(list);
});

app.get('/api/kilo/jobs/:id', requireAuth, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'tache_introuvable', message: 'Tâche introuvable (peut-être purgée).' });
  res.json(jobView(job, true));
});

app.post('/api/kilo/jobs/:id/stop', requireAuth, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'tache_introuvable', message: 'Tâche introuvable.' });
  if (job.status === 'running') {
    job.stopRequested = true;
    appendJobOutput(job, '\n[arrêt demandé depuis le dashboard]\n');
    await killJobTree(job);
  }
  res.json({ ok: true, id: job.id, status: job.status });
});

// ---------- agent IA multi-fournisseur ----------

app.post('/api/agent/prompt', requireAuth, (req, res) => {
  const body = req.body || {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'prompt_requis', message: 'Écrivez un prompt pour l\'agent.' });
  if (prompt.length > 8000) return res.status(400).json({ error: 'prompt_trop_long', message: 'Prompt trop long (8000 caractères max).' });
  const agent = String(body.agent || 'kilo');
  const auto = body.auto === true;
  const continueSession = body.continueSession !== false;

  // Kilo (accès local shell) et tout mode auto exigent le second PIN.
  // Les autres fournisseurs en mode manuel ne déclenchent pas d'exécution locale.
  const needsShell = auto || agent === 'kilo';
  if (needsShell && !shellPinGate(req, res)) return;

  if (agent === 'kilo') {
    const job = startKiloPromptJob(prompt, auto, continueSession);
    logAudit('agent_prompt', agent, true, req, 'auto=' + auto + ' continue=' + continueSession);
    console.log('[agent] prompt kilo, tache ' + job.id + (auto ? ' (auto-approve)' : '') + (continueSession ? ' (suite de session)' : ' (nouvelle session)'));
    return res.status(202).json({ ok: true, id: job.id, agent: 'kilo' });
  }

  // Autres fournisseurs : vérifier la clé API configurée dans .env
  if (agent === 'claude') {
    if (!process.env.CLAUDE_API_KEY) {
      return res.status(400).json({
        error: 'cle_api_manquante',
        message: 'Claude non configuré. Définissez CLAUDE_API_KEY dans le fichier .env du PC, puis redémarrez le serveur.'
      });
    }
    return res.status(400).json({
      error: 'non_implemente',
      message: "L'intégration Claude API n'est pas encore implémentée dans cette version. Configurez CLAUDE_API_KEY et ouvrez une issue pour l'activer."
    });
  }
  if (agent === 'cline') {
    if (!process.env.CLINE_API_KEY) {
      return res.status(400).json({
        error: 'cle_api_manquante',
        message: 'Cline non configuré. Définissez CLINE_API_KEY dans le fichier .env du PC, puis redémarrez le serveur.'
      });
    }
    return res.status(400).json({
      error: 'non_implemente',
      message: "L'intégration Cline n'est pas encore implémentée dans cette version. Configurez CLINE_API_KEY et ouvrez une issue pour l'activer."
    });
  }
  if (agent === 'custom') {
    if (!process.env.CUSTOM_AGENT_URL || !process.env.CUSTOM_AGENT_KEY) {
      return res.status(400).json({
        error: 'cle_api_manquante',
        message: 'Agent personnalisé non configuré. Définissez CUSTOM_AGENT_URL et CUSTOM_AGENT_KEY dans le fichier .env du PC, puis redémarrez le serveur.'
      });
    }
    return res.status(400).json({
      error: 'non_implemente',
      message: "L'intégration agent personnalisé n'est pas encore implémentée dans cette version. Configurez CUSTOM_AGENT_URL et CUSTOM_AGENT_KEY et ouvrez une issue pour l'activer."
    });
  }

  res.status(400).json({ error: 'agent_inconnu', message: 'Agent inconnu : ' + agent });
});

// ---------- erreurs ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'route_introuvable', message: 'Route API introuvable.' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'json_invalide', message: 'Requete JSON invalide.' });
  }
  console.error('[serveur]', err && err.message);
  res.status(500).json({ error: 'erreur_interne', message: 'Erreur interne du serveur.' });
});

// ---------- WebSocket : un seul producteur, diffusion a tous les clients ----------
const server = require('http').createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
const wsClients = new Set();

function broadcast(payload) {
  const msg = JSON.stringify(payload);
  for (const ws of wsClients) {
    if (ws.readyState === 1) ws.send(msg);
  }
}

function handleListenError(err) {
  if (workerProc) { try { workerProc.kill(); } catch (e) { /* déjà arrêté */ } }
  if (err && err.code === 'EADDRINUSE') {
    console.error('');
    console.error('[serveur] Le port ' + PORT + ' est deja utilise : une autre instance du dashboard tourne deja.');
    console.error('[serveur] Si vous voyez deja le dashboard sur http://127.0.0.1:' + PORT + ', tout est normal : fermez ce terminal.');
    console.error('[serveur] Sinon, arrêtez l\'autre instance (ou changez PORT dans .env) puis relancez.');
  } else {
    console.error('[serveur] Erreur de demarrage :', err && err.message);
  }
  process.exit(1);
}
server.on('error', handleListenError);
wss.on('error', handleListenError);

const MAX_WS_CLIENTS = 25;
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-navigateur : le ticket a usage unique reste requis
  try { return new URL(origin).host === String(req.headers.host || '').toLowerCase(); }
  catch (e) { return false; }
}

wss.on('connection', (ws, req) => {
  let ticket = '';
  try {
    ticket = new URL(req.url, 'http://localhost').searchParams.get('ticket') || '';
  } catch (e) { /* ignore */ }
  const entry = ticket ? wsTickets.get(ticket) : null;
  if (ticket) wsTickets.delete(ticket); // a usage unique
  if (!entry || entry.exp <= Date.now() || !originAllowed(req)) {
    ws.close(1008, 'non_authentifie');
    return;
  }
  const token = entry.token;
  const exp = sessions.get(token);
  if (!exp || exp <= Date.now() || lockedTokens.has(token)) {
    ws.close(1008, 'session_verrouillee');
    return;
  }
  if (wsClients.size >= MAX_WS_CLIENTS) {
    ws.close(1013, 'serveur_busy');
    return;
  }
  wsClients.add(ws);
  ws.token = token;
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => wsClients.delete(ws));
  ws.on('error', () => wsClients.delete(ws));
  if (lastStats && ws.readyState === 1) ws.send(JSON.stringify(lastStats));
  if (ws.readyState === 1) broadcastStatic();
});

const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const ws of wsClients) {
    if (!ws.isAlive) { ws.terminate(); wsClients.delete(ws); continue; }
    ws.isAlive = false;
    if (ws.readyState !== 1) continue;
    // Fermeture defensive : le lock/changement de PIN ferme deja, mais une
    // session peut expirer (8 h) alors que le socket reste ouvert.
    const exp = sessions.get(ws.token);
    if (!exp || exp <= now || lockedTokens.has(ws.token)) {
      try { ws.close(1008, 'session_expiree'); } catch (e) { /* deja ferme */ }
      wsClients.delete(ws);
      continue;
    }
    ws.ping();
  }
}, 20000);
heartbeat.unref();

function closeAllWS(code, reason) {
  for (const ws of wsClients) { try { ws.close(code, reason); } catch (e) { /* deja ferme */ } }
  wsClients.clear();
}
function invalidateAllSessions(reason) {
  sessions.clear();
  lockedTokens.clear();
  wsTickets.clear();
  closeAllWS(1008, reason);
}

// Rechargement PIN/SHELL_PIN a chaud. Un PIN vide ou faible en production
// n'est jamais applique : fail-closed (login desactive ou ancien PIN conserve).
fs.watchFile(ENV_FILE, { interval: 1000 }, () => {
  try {
    const parsed = require('dotenv').parse(fs.readFileSync(ENV_FILE, 'utf8'));
    const nextPin = normalizePin(parsed.PIN);
    if (nextPin !== PIN) {
      if (!nextPin) {
        PIN = '';
        invalidateAllSessions('pin_vide');
        console.error('[securite] PIN vide dans .env : sessions invalidees et login desactive (fail-closed).');
      } else {
        const problem = isWeakPin(nextPin);
        if (problem && !DEV) {
          console.error('[securite] PIN refuse au rechargement : ' + problem + '. Ancien PIN conserve ; corrigez .env puis redemarrez.');
        } else {
          PIN = nextPin;
          invalidateAllSessions('pin_modifie');
          console.log('[pin] PIN mis a jour depuis .env (' + PIN.length + ' caracteres). Sessions invalidees, reconnexion requise.');
        }
      }
    }
    const nextShell = normalizePin(parsed.SHELL_PIN);
    if (nextShell !== SHELL_PIN) {
      SHELL_PIN = nextShell;
      console.log(nextShell
        ? '[shellpin] SHELL_PIN mis a jour depuis .env.'
        : '[shellpin] SHELL_PIN retire : commandes shell et actions destructives desactivees.');
    }
  } catch (e) { /* fichier en cours d'ecriture, on reessaiera au prochain changement */ }
});

// ---------- demarrage ----------
function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    const isVirtual = /^(vEthernet|VMware|VirtualBox|Hyper-V|wsl)/i.test(name);
    if (isVirtual && !/tailscale/i.test(name)) continue;
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('169.254')) {
        out.push({ address: iface.address, interface: name, isTailscale: /tailscale/i.test(name) });
      }
    }
  }
  return out;
}

function start() {
  const t0 = Date.now();
  startWorker();
  refreshStaticInfo().catch(() => {});
  refreshGpu().catch(() => {});
  setInterval(() => { refreshStaticInfo().catch(() => {}); }, 300000).unref();
  setInterval(() => { refreshGpu().catch(() => {}); }, 60000).unref();

  server.listen(PORT, HOST, () => {
    const ips = lanAddresses();
    const primary = ips[0] || '127.0.0.1';
    const url = 'http://' + primary + ':' + PORT;
    const tailscaleIp = ips.find(i => i.isTailscale);
    console.log('');
    console.log('  PC Dashboard demarre (' + (Date.now() - t0) + ' ms)');
    console.log('  Local   : http://127.0.0.1:' + PORT);
    for (const ip of ips) {
      const label = ip.isTailscale ? ' Tailscale :' : ' Reseau  :';
      console.log(label + ' http://' + ip.address + ':' + PORT + ' (' + ip.interface + ')');
    }
    if (tailscaleIp) console.log('  Tailscale IP detectee : ' + tailscaleIp.address + ':' + PORT);
    console.log('  PIN     : charge depuis .env (' + PIN.length + ' caracteres, modifiable a chaud)');
    console.log('  SHELL_PIN : ' + (SHELL_PIN ? 'configure (second PIN requis pour shell/auto/destructif)' : 'ABSENT : actions shell/auto/destructives desactivees'));
    console.log('  QR code a flasher avec l\'iPhone :');
    try {
      require('qrcode-terminal').generate(url, { small: true }, qr => console.log(qr));
    } catch (e) { console.log('  (qrcode-terminal indisponible)'); }
    console.log('  Rappel  : acces LAN uniquement, pas de redirection de port exposee sur Internet.');
    console.log('');
  });

  const shutdown = () => {
    shuttingDown = true;
    if (workerRestartTimer) clearTimeout(workerRestartTimer);
    if (workerProc) workerProc.kill();
    for (const job of jobs.values()) {
      if (job.proc && job.proc.pid != null) {
        execFile('taskkill.exe', ['/PID', String(job.proc.pid), '/T', '/F'], { timeout: 5000 }, () => {});
      }
    }
    wss.close();
    for (const ws of wsClients) { try { ws.close(1001, 'shutdown'); } catch (e) { /* deja ferme */ } }
    wsTickets.clear();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) start();

module.exports = { app, server, sessions };
