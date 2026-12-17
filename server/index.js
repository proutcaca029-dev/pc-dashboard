'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const express = require('express');
const rateLimit = require('express-rate-limit');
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

function normalizePin(v) {
  if (v === undefined || v === null) return '';
  return String(v).trim().replace(/^["']|["']$/g, '').trim();
}

let PIN = normalizePin(process.env.PIN) || '1234';
let pinFromEnv = Boolean(normalizePin(process.env.PIN));
const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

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

function resolveProjectPath(projectId) {
  if (!projectId) return defaultProject ? defaultProject.path : ROOT;
  const p = projects.find(x => x.id === projectId);
  return p ? p.path : ROOT;
}

function isProtected(name) {
  const n = String(name || '').toLowerCase();
  return protectedProcesses.has(n);
}

// ---------- sessions ----------
const sessions = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
setInterval(() => {
  const now = Date.now();
  for (const [token, exp] of sessions) if (exp <= now) sessions.delete(token);
}, 60 * 1000).unref();

function pinEquals(candidate) {
  const a = crypto.createHash('sha256').update(String(candidate)).digest();
  const b = crypto.createHash('sha256').update(PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

let pinAttempts = 0;
let pinBlockedUntil = 0;

// Rechargement du PIN a chaud : modifier PIN dans .env prend effet sans redemarrer le serveur.
fs.watchFile(ENV_FILE, { interval: 1000 }, () => {
  try {
    const parsed = require('dotenv').parse(fs.readFileSync(ENV_FILE, 'utf8'));
    const next = normalizePin(parsed.PIN);
    if (next && next !== PIN) {
      PIN = next;
      pinFromEnv = true;
      sessions.clear();
      pinAttempts = 0;
      pinBlockedUntil = 0;
      console.log('[pin] PIN mis a jour depuis .env (' + PIN.length + ' caracteres). Sessions invalidees, reconnexion requise.');
    }
  } catch (e) { /* fichier en cours d'ecriture, on reessaiera au prochain changement */ }
});

// ---------- app express ----------
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self' ws: wss:; font-src 'self' data:; base-uri 'self'; form-action 'self'");
  next();
});
app.use(express.json({ limit: '16kb' }));
app.use(express.static(path.join(ROOT, 'public'), {
  setHeaders(res, filePath) {
    if (/\.(html|js|css|json)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));

function getToken(req) {
  const header = req.headers['x-session-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}
function requireAuth(req, res, next) {
  const token = getToken(req);
  const exp = token ? sessions.get(token) : undefined;
  if (!exp || exp <= Date.now()) {
    if (token) sessions.delete(token);
    return res.status(401).json({ error: 'non_authentifie', message: 'Session expiree ou PIN change. Reconnectez-vous.' });
  }
  next();
}

const loginLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });

app.get('/api/health', (req, res) => res.json({ ok: true, uptimeSec: Math.round(process.uptime()) }));
app.get('/api/me', requireAuth, (req, res) => res.json({
  ok: true,
  hostname: os.hostname(),
  uptimeSec: Math.round(process.uptime()),
  expiresAt: sessions.get(getToken(req)) || null
}));

app.post('/api/login', loginLimiter, (req, res) => {
  const now = Date.now();
  if (pinBlockedUntil > now) {
    return res.status(429).json({
      error: 'pin_bloque',
      retryInSec: Math.ceil((pinBlockedUntil - now) / 1000),
      message: 'Trop de tentatives. Reessayez dans un instant.'
    });
  }
  const raw = req.body ? req.body.pin : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return res.status(400).json({ error: 'pin_requis', message: 'Entrez le PIN.' });
  }
  if (pinEquals(normalizePin(raw))) {
    pinAttempts = 0;
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, now + SESSION_TTL_MS);
    return res.json({ ok: true, token, expiresAt: now + SESSION_TTL_MS });
  }
  pinAttempts += 1;
  let retryInSec = 0;
  if (pinAttempts >= 5) {
    pinBlockedUntil = now + 30 * 1000;
    retryInSec = 30;
    pinAttempts = 0;
  }
  return res.status(401).json({
    error: 'pin_invalide',
    retryInSec,
    attemptsLeft: retryInSec ? 0 : Math.max(0, 5 - pinAttempts),
    message: retryInSec
      ? 'Trop d\'essais : connexion bloquee 30 secondes.'
      : 'PIN incorrect (' + Math.max(0, 5 - pinAttempts) + ' essai(s) restant(s) avant blocage).'
  });
});

app.post('/api/logout', (req, res) => {
  const token = getToken(req);
  if (token) sessions.delete(token);
  res.json({ ok: true });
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
    uptimeSec: Math.round(process.uptime())
  };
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
  const snapshot = composeSnapshot({
    ts: dyn.ts,
    cpu: dyn.cpu,
    perCore: Array.isArray(dyn.perCore) ? dyn.perCore : [],
    availMB: dyn.availMB,
    net: (Array.isArray(dyn.net) ? dyn.net : []).map(n => ({
      iface: String(n.name || 'reseau'),
      rxSec: Number(n.rx) || 0,
      txSec: Number(n.tx) || 0
    }))
  });
  lastStats = snapshot;
  broadcast(snapshot);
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
  const [cpuR, osR, fsR, tempR] = await Promise.allSettled([
    si.cpu(), si.osInfo(), si.fsSize(), withTimeout(si.cpuTemperature(), 5000)
  ]);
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
    staticInfo.disks = fsR.value.map(d => ({
      device: d.mount || d.fs,
      type: d.type || '',
      fs: d.fs || '',
      size: d.size || 0,
      used: d.used || 0,
      free: d.available || 0,
      usePercent: d.use != null ? d.use : (d.size ? (d.used / d.size) * 100 : null)
    }));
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
  if (lastStats) lastStats = composeSnapshot({ ts: lastStats.ts, cpu: lastStats.cpu.usage, perCore: lastStats.cpu.perCore, availMB: lastStats.ram.available / 1024 / 1024, net: lastStats.net.map(n => ({ name: n.iface, rx: n.rxSec, tx: n.txSec })) });
}

async function refreshGpu() {
  try {
    const g = await si.graphics();
    const controllers = (g && g.controllers) || [];
    staticInfo.gpu = controllers.map(c => ({
      model: c.model || c.name || 'GPU',
      vendor: c.vendor || '',
      vramTotal: c.memoryTotal != null ? c.memoryTotal * 1024 * 1024 : (c.vram != null ? c.vram * 1024 * 1024 : null),
      vramUsed: c.memoryUsed != null ? c.memoryUsed * 1024 * 1024 : null,
      load: c.utilizationGpu != null ? c.utilizationGpu : null,
      temp: c.temperatureGpu != null ? c.temperatureGpu : null
    }));
    if (lastStats) lastStats.gpu = staticInfo.gpu;
  } catch (e) { /* GPU indisponible sur cette machine : liste vide affichee proprement */ }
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

// ---------- processus ----------
app.get('/api/processes', requireAuth, async (req, res) => {
  try {
    const pr = await si.processes();
    const grouped = new Map();
    for (const p of pr.list || []) {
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
  let list = [];
  try { list = (await si.processes()).list || []; } catch (e) { /* on tente quand meme taskkill */ }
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
  if (!killed.length) {
    const allProtected = failed.every(f => f.error === 'processus_protege');
    return res.status(allProtected ? 403 : 500).json({ error: allProtected ? 'processus_protege' : 'echec_taskkill', killed, failed, message: 'Aucun processus ferme.' });
  }
  res.json({ ok: true, killed, failed });
});

// ---------- media / volume ----------
// Touches multimedia via SMTC (media.ps1) : controle session Windows active.
// SendKeys envoyait le caractere Unicode a la fenetre active, sans effet.
const MEDIA_ACTIONS = new Set(['playpause', 'next', 'prev', 'volup', 'voldown', 'mute']);

app.post('/api/media', requireAuth, async (req, res) => {
  const { action, value } = req.body || {};
  try {
    if (action === 'setvol') {
      const v = Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
      const out = await runPowerShellScript(VOLUME_PS, ['-Action', 'set', '-Value', String(v)]);
      return res.json(Object.assign({ ok: true }, JSON.parse(out)));
    }
    if (action === 'getvol') {
      const out = await runPowerShellScript(VOLUME_PS, ['-Action', 'get']);
      return res.json(Object.assign({ ok: true }, JSON.parse(out)));
    }
    if (action === 'mute' || action === 'toggle-mute' || action === 'unmute') {
      const out = await runPowerShellScript(VOLUME_PS, ['-Action', action === 'unmute' ? 'unmute' : 'toggle-mute']);
      return res.json(Object.assign({ ok: true }, JSON.parse(out)));
    }
    if (!MEDIA_ACTIONS.has(action)) return res.status(400).json({ error: 'action_inconnue', message: 'Action media inconnue.' });
    const out = await runPowerShellScript(MEDIA_PS, ['-Action', action]);
    const data = JSON.parse(out);
    if (!data.ok) return res.status(500).json({ error: 'echec_media', message: data.error || 'Echec action media' });
    res.json({ ok: true, status: data.status, controls: data.controls });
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
  try {
    await execFileAsync(def[0], def[1], { timeout: 10000 });
    res.json({ ok: true });
  } catch (e) {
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
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'echec_lancement', message: 'Echec du lancement.' });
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

app.post('/api/kilo/prompt', requireAuth, (req, res) => {
  const body = req.body || {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'prompt_requis', message: 'Écrivez un prompt pour Kilo.' });
  if (prompt.length > 8000) return res.status(400).json({ error: 'prompt_trop_long', message: 'Prompt trop long (8000 caractères max).' });
  const auto = body.auto === true;
  const continueSession = body.continueSession !== false;
  const job = startJob('prompt', prompt.split('\n')[0].slice(0, 120), () => {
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
  console.log('[kilo] prompt reçu, tâche ' + job.id + (auto ? ' (auto-approve)' : '') + (continueSession ? ' (suite de session)' : ' (nouvelle session)'));
  res.status(202).json({ ok: true, id: job.id });
});

app.post('/api/kilo/command', requireAuth, (req, res) => {
  const body = req.body || {};
  const command = String(body.command || '').trim();
  if (!command) return res.status(400).json({ error: 'commande_requise', message: 'Écrivez une commande à exécuter.' });
  if (command.length > 4000) return res.status(400).json({ error: 'commande_trop_longue', message: 'Commande trop longue (4000 caractères max).' });
  let timeoutSec = Number(body.timeoutSec);
  if (!Number.isFinite(timeoutSec)) timeoutSec = 300;
  timeoutSec = Math.max(0, Math.min(3600, Math.round(timeoutSec)));
  const cwd = resolveProjectPath(body.projectId);
  const job = startJob('command', command.slice(0, 200), () => spawn(
    PS,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command],
    { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  ), timeoutSec > 0 ? timeoutSec * 1000 : 0);
  console.log('[kilo] commande reçue, tâche ' + job.id + ' dans ' + cwd + ' : ' + command.slice(0, 120));
  res.status(202).json({ ok: true, id: job.id });
});

app.get('/api/projects', requireAuth, (req, res) => {
  res.json({ projects, default: defaultProject ? defaultProject.id : null });
});

app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    theme: config.theme || {},
    ui: config.ui || {}
  });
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

function createPromptJob(prompt, auto, continueSession) {
  return startJob('prompt', prompt.split('\n')[0].slice(0, 120), () => {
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

app.post('/api/agent/prompt', requireAuth, (req, res) => {
  const body = req.body || {};
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: 'prompt_requis', message: 'Écrivez un prompt pour l\'agent.' });
  if (prompt.length > 8000) return res.status(400).json({ error: 'prompt_trop_long', message: 'Prompt trop long (8000 caractères max).' });
  const agent = String(body.agent || 'kilo');
  const auto = body.auto === true;
  const continueSession = body.continueSession !== false;

  if (agent === 'kilo') {
    const job = createPromptJob(prompt, auto, continueSession);
    console.log('[agent] prompt kilo, tâche ' + job.id + (auto ? ' (auto-approve)' : '') + (continueSession ? ' (suite de session)' : ' (nouvelle session)'));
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

wss.on('connection', (ws, req) => {
  let token = '';
  try {
    const url = new URL(req.url, 'http://localhost');
    token = url.searchParams.get('token') || '';
  } catch (e) { /* ignore */ }
  if (!token) {
    const proto = req.headers['sec-websocket-protocol'];
    if (typeof proto === 'string' && proto) token = proto.split(',')[0].trim();
  }
  const exp = sessions.get(token);
  if (!exp || exp <= Date.now()) {
    ws.close(1008, 'non_authentifie');
    return;
  }
  wsClients.add(ws);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => wsClients.delete(ws));
  ws.on('error', () => wsClients.delete(ws));
  if (lastStats && ws.readyState === 1) ws.send(JSON.stringify(lastStats));
});

const heartbeat = setInterval(() => {
  for (const ws of wsClients) {
    if (!ws.isAlive) { ws.terminate(); wsClients.delete(ws); continue; }
    ws.isAlive = false;
    if (ws.readyState === 1) ws.ping();
  }
}, 20000);
heartbeat.unref();

// ---------- demarrage ----------
function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name] || []) {
      if (iface.family === 'IPv4' && !iface.internal && !iface.address.startsWith('169.254')) out.push(iface.address);
    }
  }
  return out;
}

function start() {
  const t0 = Date.now();
  startWorker();
  refreshStaticInfo().catch(() => {});
  refreshGpu().catch(() => {});
  setInterval(() => { refreshStaticInfo().catch(() => {}); }, 120000).unref();
  setInterval(() => { refreshGpu().catch(() => {}); }, 30000).unref();

  server.listen(PORT, HOST, () => {
    const ips = lanAddresses();
    const primary = ips[0] || '127.0.0.1';
    const url = 'http://' + primary + ':' + PORT;
    console.log('');
    console.log('  PC Dashboard demarre (' + (Date.now() - t0) + ' ms)');
    console.log('  Local   : http://127.0.0.1:' + PORT);
    for (const ip of ips) console.log('  Reseau  : http://' + ip + ':' + PORT);
    console.log('  PIN     : ' + (pinFromEnv ? 'charge depuis .env' : 'PAR DEFAUT (1234) — definissez PIN dans .env !') +
      ' (' + PIN.length + ' caracteres, modifiable a chaud dans .env)');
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
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) start();

module.exports = { app, server, sessions };
