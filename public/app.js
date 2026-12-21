'use strict';
/* PC Dashboard — frontend v2
   Points clés :
   - la session stockée est VALIDÉE (/api/me) avant d'afficher l'app :
     token mort (serveur redémarré / PIN changé) => retour à l'écran PIN
     avec un message clair, jamais d'écran vide.
   - toutes les erreurs réseau/API s'affichent (toast / message), rien n'est avalé.
   - graphiques en axe "catégorie" (pas besoin d'adaptateur de dates Chart.js).
*/
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const state = {
  token: sessionStorage.getItem('pc_token') || '',
  lockedToken: '',
  ws: null,
  wsBackoff: 1000,
  wsIntentionalClose: false,
  appInitialized: false,
  charts: {},
  chartsRetry: null,
  history: { labels: [], cpu: [], ram: [], gpu: [], up: [], down: [] },
  MAX_POINTS: 60,
  disksSignature: '',
  procCache: [],
  procTimer: null,
  kiloTimer: null,
  monitoringTimer: null,
  kiloSig: '',
  procSort: 'cpu',
  actionsWired: false,
  selectedAgent: 'kilo',
  apiKeys: { claude: '', cline: '', custom: '' },
  projects: [],
  selectedProjectId: null,
  cfg: { theme: {}, ui: {} },
  static: { cpu: {}, gpu: [], disks: [], hostname: '', osLabel: '' },
  wsMsgCount: 0,
  visibilityPaused: false,
  alerts: {},
  alertBannerDismissed: false,
  alertCfg: {},
  historyMode: null,
  chartPoints: { labels: [], cpu: [], ram: [], gpu: [], up: [], down: [] },
  historyMax: 600,
  inactivityLockMinutes: 0,
  inactivityTimer: null,
  lastActivity: Date.now(),
  isLocked: false,
  shellPinConfigured: false,
  screenshotEnabled: false
};
const MAX_WS_BACKOFF = 10000;
const CHART_UPDATE_EVERY = 3; // maj graphiques 1 msg sur 3 (economie mobile)

/* ---------- utilitaires ---------- */
function esc(v) {
  return String(v == null ? '' : v)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return (i === 0 ? String(Math.round(v)) : v.toFixed(1).replace('.', ',').replace(',0', '')) + ' ' + units[i];
}
function fmtRate(bytesPerSec) {
  const n = Number(bytesPerSec);
  if (!Number.isFinite(n) || n <= 0) return '0 o/s';
  return fmtBytes(n) + '/s';
}
function fmtPct(v, digits) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '— %';
  return n.toFixed(digits == null ? 0 : digits).replace('.', ',') + ' %';
}
/* n'accepte que des data URI images sûres (pochette SMTC / capture locale) */
const MAX_IMAGE_URI = 10 * 1024 * 1024; // 10 Mo : une capture d'ecran haute resolution peut depasser 2 Mo
function safeImageSrc(v) {
  if (typeof v !== 'string') return null;
  if (!/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(v)) return null;
  if (v.length > MAX_IMAGE_URI) return null;
  return v;
}
function toast(message, type) {
  const box = $('#toasts');
  const el = document.createElement('div');
  el.className = 'toast' + (type ? ' ' + type : '');
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => el.classList.add('show'), 10);
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 300);
  }, 3600);
}

/* ---------- modale de confirmation (promesse) ---------- */
let modalResolve = null;
function confirmModal({ title, message, confirmLabel, danger }) {
  $('#modalTitle').textContent = title;
  $('#modalMessage').textContent = message;
  const btn = $('#modalConfirm');
  btn.textContent = confirmLabel || 'Confirmer';
  btn.classList.toggle('danger', !!danger);
  $('#modal').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  return new Promise((resolve) => { modalResolve = resolve; });
}
function closeModal(value) {
  $('#modal').classList.add('hidden');
  document.body.style.overflow = '';
  if (modalResolve) { modalResolve(value); modalResolve = null; }
}
$('#modalCancel').addEventListener('click', () => closeModal(false));
$('#modalConfirm').addEventListener('click', () => closeModal(true));
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(false); });

/* ---------- modale second PIN (jamais stockée) ---------- */
let pinResolve = null;
function askShellPin(message) {
  $('#pinModalTitle').textContent = 'Second PIN requis';
  $('#pinModalMessage').textContent = message || 'Saisissez le second PIN pour autoriser cette action.';
  $('#pinModalInput').value = '';
  $('#pinModalError').classList.add('hidden');
  $('#pinModal').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  return new Promise(resolve => { pinResolve = resolve; });
}
function closePinModal(value) {
  $('#pinModal').classList.add('hidden');
  $('#pinModalInput').value = '';
  document.body.style.overflow = '';
  if (pinResolve) { pinResolve(value); pinResolve = null; }
}
$('#pinModalCancel').addEventListener('click', () => closePinModal(null));
$('#pinModalConfirm').addEventListener('click', () => closePinModal($('#pinModalInput').value));
$('#pinModal').addEventListener('click', (e) => { if (e.target.id === 'pinModal') closePinModal(null); });
$('#pinModalInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('#pinModalConfirm').click(); }
  if (e.key === 'Escape') { e.preventDefault(); closePinModal(null); }
});

/* ---------- écrans / session ---------- */
function showScreen(name) {
  if (name === 'app') { showAppScreen(); return; }
  if (name === 'lock') { showLockScreen(); return; }
  $('#lockScreen').classList.add('hidden');
  $('#login').classList.toggle('hidden', name !== 'login');
  $('#app').classList.add('hidden');
  document.title = name === 'login' ? 'PC Dashboard — Connexion' : 'PC Dashboard';
}
function setToken(t) {
  state.token = t || '';
  if (state.token) sessionStorage.setItem('pc_token', state.token);
  else sessionStorage.removeItem('pc_token');
}
function setLoginNotice(msg) {
  const el = $('#loginNotice');
  if (!msg) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.textContent = msg;
  el.classList.remove('hidden');
}
function stopRealtime() {
  state.wsIntentionalClose = true;
  if (state.ws) { try { state.ws.close(); } catch (e) { /* déjà fermé */ } state.ws = null; }
  state.wsIntentionalClose = false;
  state.wsMsgCount = 0;
  state.visibilityPaused = false;
  stopProcTimer();
  stopKiloTimer();
  stopMonitoringPoll();
  stopMediaPoll();
  setConnStatus('off', 'Déconnecté');
  /* Vide l'aperçu capture : aucune image ne doit rester visible après verrouillage/déconnexion. */
  const screenshotImg = $('#screenshotImg');
  const screenshotResult = $('#screenshotResult');
  if (screenshotImg) { screenshotImg.removeAttribute('src'); }
  if (screenshotResult) screenshotResult.classList.add('hidden');
}
function handleAuthExpired(message) {
  const wasLoggedIn = state.token || state.lockedToken || !$('#app').classList.contains('hidden');
  state.lockedToken = '';
  setToken('');
  stopRealtime();
  showScreen('login');
  if (wasLoggedIn) {
    setLoginNotice(message || 'Session expirée ou PIN changé sur le PC. Saisissez le nouveau PIN pour vous reconnecter.');
    toast('Session expirée — reconnectez-vous.', 'warn');
  }
  const pin = $('#pinInput');
  pin.value = '';
  setTimeout(() => pin.focus({ preventScroll: true }), 50);
}

function showLockScreen() {
  $('#app').classList.add('hidden');
  $('#lockScreen').classList.remove('hidden');
  document.title = 'PC Dashboard — Verrouillé';
  const pin = $('#lockPinInput');
  if (pin) { pin.value = ''; pin.focus({ preventScroll: true }); }
}
function showAppScreen() {
  $('#login').classList.add('hidden');
  $('#lockScreen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  document.title = 'PC Dashboard';
}
function handleLocked() {
  if (!state.token && !state.lockedToken) { handleAuthExpired('Session verrouillée ou expirée. Reconnectez-vous.'); return; }
  state.lockedToken = state.lockedToken || state.token;
  setToken(''); // le token n'est plus en sessionStorage ; il reste en mémoire pour déverrouiller
  stopRealtime();
  showLockScreen();
}

/* ---------- couche API ---------- */
async function api(path, options) {
  const opts = options || {};
  const headers = Object.assign({}, opts.headers || {});
  const token = opts.token || state.token;
  if (token) headers['X-Session-Token'] = token;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  let res;
  try {
    res = await fetch('/api' + path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
  } catch (e) {
    throw new Error('Serveur inaccessible. Vérifiez que le serveur tourne sur le PC et que vous êtes sur le même Wi-Fi.');
  }
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (res.status === 423 && opts.auth !== false) {
    handleLocked();
    throw new Error((data && data.message) || 'Session verrouillée. Déverrouillez avec le PIN.');
  }
  if (res.status === 401 && opts.auth !== false) {
    handleAuthExpired(data && data.message);
    throw new Error((data && data.message) || 'Session expirée.');
  }
  if (!res.ok) {
    const err = new Error((data && (data.message || data.error)) || ('Erreur serveur (HTTP ' + res.status + ').'));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ---------- connexion ---------- */
async function login(ev) {
  if (ev) ev.preventDefault();
  const pinInput = $('#pinInput');
  const errEl = $('#loginError');
  const btn = $('#loginBtn');
  const card = $('.login-wrap');
  const pin = pinInput.value.trim();
  errEl.textContent = '';
  if (!pin) { errEl.textContent = 'Entrez le PIN.'; pinInput.focus(); return; }
  btn.disabled = true;
  const oldLabel = btn.textContent;
  btn.textContent = 'Connexion…';
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin })
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || !data || !data.token) {
      let msg;
      if (data && data.error === 'pin_bloque') msg = 'Trop de tentatives : réessayez dans ' + (data.retryInSec || 30) + ' s.';
      else if (data && data.error === 'trop_de_tentatives') msg = 'Trop de tentatives. Réessayez plus tard.';
      else if (data && data.message) msg = data.message;
      else if (data && data.error === 'pin_invalide') msg = 'PIN incorrect.';
      else msg = 'Connexion refusée (HTTP ' + res.status + ').';
      errEl.textContent = msg;
      card.classList.remove('shake');
      void card.offsetWidth;
      card.classList.add('shake');
      pinInput.select();
      return;
    }
    setToken(data.token);
    setLoginNotice('');
    errEl.textContent = '';
    pinInput.value = '';
    initApp();
  } catch (e) {
    errEl.textContent = 'Serveur inaccessible. Démarrez le serveur sur le PC (npm start), puis vérifiez le même réseau Wi-Fi.';
  } finally {
    btn.disabled = false;
    btn.textContent = oldLabel;
  }
}
$('#loginForm').addEventListener('submit', login);

async function logout() {
  try { await api('/logout', { method: 'POST', auth: false, token: state.lockedToken || state.token }); } catch (e) { /* on nettoie localement quoi qu'il arrive */ }
  state.lockedToken = '';
  setToken('');
  stopRealtime();
  showScreen('login');
  setLoginNotice('Vous êtes déconnecté. À bientôt !');
  $('#pinInput').value = '';
  $('#lockPinInput').value = '';
}
$('#logoutBtn').addEventListener('click', logout);

/* ---------- statut connexion temps réel ---------- */
function setConnStatus(kind, label) {
  const pill = $('#connStatus');
  if (pill) pill.className = 'conn-pill ' + kind;
  const text = $('#connText');
  if (text) text.textContent = label;
  const banner = $('#serverBanner');
  if (banner) banner.classList.toggle('hidden', kind !== 'offline');
}
const retryBanner = $('#retryBanner');
if (retryBanner) {
  retryBanner.addEventListener('click', () => {
    if (state.token) {
      connectWS();
      fetchMonitoringOnce();
    }
  });
}

/* ---------- WebSocket ---------- */
async function connectWS() {
  if (!state.token || state.ws || state.wsConnecting) return;
  state.wsConnecting = true;
  let ticket;
  try {
    const r = await api('/ws/ticket', { method: 'POST' });
    ticket = r && r.ticket;
  } catch (e) {
    state.wsConnecting = false;
    setConnStatus('offline', 'Reconnexion…');
    startMonitoringPoll();
    scheduleReconnect();
    return;
  }
  if (!ticket) { state.wsConnecting = false; return; }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = proto + '//' + location.host + '/ws?ticket=' + encodeURIComponent(ticket);
  let ws;
  try { ws = new WebSocket(url); } catch (e) { state.wsConnecting = false; scheduleReconnect(); return; }
  state.ws = ws;
  state.wsConnecting = false;
  setConnStatus('connecting', 'Connexion…');
  ws.onopen = () => {
    state.wsBackoff = 1000;
    setConnStatus('connected', 'Temps réel');
    stopMonitoringPoll();
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (!msg || !msg.type) return;
    if (msg.type === 'static') {
      state.static = {
        cpu: msg.cpu || {},
        gpu: Array.isArray(msg.gpu) ? msg.gpu : [],
        disks: Array.isArray(msg.disks) ? msg.disks : [],
        hostname: msg.hostname || ''
      };
      renderStatic();
      return;
    }
    if (msg.type === 'stats') {
      state.wsMsgCount += 1;
      renderStats(msg);
      if (state.wsMsgCount % CHART_UPDATE_EVERY === 0) updateCharts();
      return;
    }
  };
  ws.onclose = (ev) => {
    if (state.ws === ws) state.ws = null;
    if (state.wsIntentionalClose) return;
    if (ev.code === 1008) {
      if (state.lockedToken && !state.token) handleLocked();
      else handleAuthExpired('La session n\'est plus valide (serveur redémarré ou PIN changé). Saisissez le nouveau PIN.');
      return;
    }
    setConnStatus('offline', 'Reconnexion…');
    startMonitoringPoll();
    scheduleReconnect();
  };
  ws.onerror = () => { try { ws.close(); } catch (e) { /* ignore */ } };
}
function scheduleReconnect() {
  if (state.wsIntentionalClose || !state.token) return;
  const delay = state.wsBackoff;
  state.wsBackoff = Math.min(MAX_WS_BACKOFF, state.wsBackoff * 2);
  setTimeout(() => { if (state.token && !document.hidden) connectWS(); }, delay);
}
document.addEventListener('visibilitychange', () => {
  state.visibilityPaused = document.hidden;
  if (!document.hidden && state.token && !$('#app').classList.contains('hidden') && !state.ws) {
    connectWS();
    startProcTimer();
    startMediaPoll();
    startMonitoringPoll();
  } else if (document.hidden) {
    stopProcTimer();
    stopMediaPoll();
    stopMonitoringPoll();
  }
});

/* ---------- rendu monitoring ---------- */
function setBar(el, pct) {
  const v = Number(pct);
  const safe = Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0;
  el.style.width = safe + '%';
  const gauge = el.parentElement;
  gauge.classList.toggle('hot', safe >= 90);
  gauge.classList.toggle('warn-bar', safe >= 75 && safe < 90);
  gauge.dataset.level = safe >= 80 ? 'critical' : safe >= 50 ? 'elevated' : 'normal';
}
function renderStats(s) {
  const cpu = s.cpu || {};
  const ram = s.ram || {};
  const net = Array.isArray(s.net) ? s.net : [];
  const gpuList = state.static.gpu.length ? state.static.gpu : (Array.isArray(s.gpu) ? s.gpu : []);
  const gpu = gpuList.find(g => g && g.load != null) || gpuList[0] || {};
  const cores = state.static.cpu.cores || (Array.isArray(cpu.perCore) ? cpu.perCore.length : null);

  $('#cpuValue').textContent = fmtPct(cpu.usage);
  setBar($('#cpuBar'), cpu.usage);
  $('#cpuSub').textContent = [
    state.static.cpu.name || null,
    cores ? cores + ' cœurs' : null,
    state.static.cpu.speedMax ? state.static.cpu.speedMax.toFixed(1).replace('.', ',') + ' GHz max' : null
  ].filter(Boolean).join(' · ') || 'Chargement…';
  $('#cpuTemp').textContent = cpu.temp != null ? 'Température : ' + Number(cpu.temp).toFixed(1).replace('.', ',') + ' °C' : ('Température : ' + (state.static.cpu.temp != null ? Number(state.static.cpu.temp).toFixed(1).replace('.', ',') + ' °C' : 'capteur indisponible'));

  /* Détail par cœur (quand le worker fournit perCore) */
  const perCore = Array.isArray(cpu.perCore) ? cpu.perCore : [];
  const coreList = $('#cpuCoreList');
  const coreToggle = $('#cpuCoresToggle');
  if (coreToggle) coreToggle.style.display = perCore.length ? 'inline-grid' : 'none';
  if (coreList) {
    coreList.innerHTML = perCore.map((v, i) => {
      const pct = Math.max(0, Math.min(100, Number(v) || 0));
      const cls = pct >= 90 ? 'crit' : pct >= 75 ? 'warn' : '';
      return '<div class="core-row"><span class="mono">Cœur ' + (i + 1) + '</span><span class="metric-value">' + pct.toFixed(0).replace('.', ',') + '%</span>' +
        '<div class="mini-bar' + (cls ? ' ' + cls : '') + '"><i></i></div></div>';
    }).join('');
    coreList.querySelectorAll('.mini-bar i').forEach((el, i) => {
      const pct = Math.max(0, Math.min(100, Number(perCore[i]) || 0));
      el.style.width = pct + '%';
    });
  }

  /* La valeur principale de la RAM est le taux d'occupation ; le détail
     occupé/total/libre reste en sous-titre, sans changer les données. */
  $('#ramValue').textContent = fmtPct(ram.percent, 1);
  setBar($('#ramBar'), ram.percent);
  $('#ramSub').textContent = fmtBytes(ram.used) + ' / ' + fmtBytes(ram.total) + ' · ' + fmtBytes(ram.available) + ' libre';
  $('#uptimeSub').textContent = formatUptime(s.uptimeSec);

  $('#gpuValue').textContent = fmtPct(gpu.load);
  setBar($('#gpuBar'), gpu.load);
  $('#gpuModel').textContent = gpu.model ? (gpu.vendor ? gpu.vendor + ' · ' : '') + gpu.model : 'GPU non détecté';
  $('#gpuSub').textContent = 'VRAM : ' + (gpu.vramUsed != null ? fmtBytes(gpu.vramUsed) : '—') +
    (gpu.vramTotal != null ? ' / ' + fmtBytes(gpu.vramTotal) : '') +
    ' · Temp : ' + (gpu.temp != null ? Number(gpu.temp).toFixed(0) + ' °C' : 'n/d');

  let down = 0;
  let up = 0;
  for (const n of net) { down += Number(n.rxSec) || 0; up += Number(n.txSec) || 0; }
  $('#netDown').textContent = fmtRate(down);
  $('#netUp').textContent = fmtRate(up);
  const activeIfaces = net.filter(n => (n.rxSec || 0) > 0 || (n.txSec || 0) > 0).length;
  $('#netIfaceSub').textContent = 'Interfaces actives : ' + activeIfaces + ' / ' + net.length;

  state.lastStatsAt = Date.now();
  $('#lastUpdate').textContent = new Date(state.lastStatsAt).toLocaleTimeString('fr-FR', { hour12: false });

  /* ---------- alertes seuils ---------- */
  if (s.alertsCfg) state.alertCfg = s.alertsCfg;
  const forSec = Number(state.alertCfg.forSec || 10) * 1000;
  const now = Date.now();
  const alabel = { cpu: 'CPU', ram: 'RAM', gpu: 'GPU', temp: 'Température', disk: 'Disque' };
  const alertIn = Array.isArray(s.alerts) ? s.alerts : [];
  const active = new Set();
  const lines = [];
  for (const al of alertIn) {
    active.add(al.metric);
    let st = state.alerts[al.metric];
    if (!st || !st.since) { st = { since: al.since || now, notified: false }; state.alerts[al.metric] = st; }
    else st.since = al.since || st.since;
    const elapsed = now - st.since;
    const overFor = elapsed >= forSec;
    const valStr = al.metric === 'temp'
      ? (Number(al.value).toFixed(1).replace('.', ',') + ' °C')
      : fmtPct(al.value, 0);
    const minS = Math.floor(Math.max(0, elapsed) / 1000);
    lines.push({ metric: al.metric, text: alabel[al.metric] + ' : ' + valStr + ' (seuil ' + fmtPct(al.threshold, 0) + ') depuis ' + minS + ' s' });
    if (overFor && !st.notified) { st.notified = true; notifyAlert(al.metric, valStr, al.threshold); }
  }
  for (const m of Object.keys(state.alerts)) if (!active.has(m)) delete state.alerts[m];
  renderAlertBanner(lines);


  pushHistory(cpu.usage, ram.percent, up, down, gpu.load);
  renderNetTable(net);
  renderDisks(state.static.disks.length ? state.static.disks : (Array.isArray(s.disks) ? s.disks : []));
  const peakKo = Math.max(1024, ...state.history.down.slice(-20), ...state.history.up.slice(-20));
  const downBar = $('#netDownBar');
  const upBar = $('#netUpBar');
  if (downBar) downBar.style.width = Math.min(100, ((down / 1024) / peakKo) * 100) + '%';
  if (upBar) upBar.style.width = Math.min(100, ((up / 1024) / peakKo) * 100) + '%';
  renderKpiSparks();
}
function notifyAlert(metric, valStr, threshold) {
  const label = { cpu: 'CPU', ram: 'RAM', gpu: 'GPU', temp: 'Température', disk: 'Disque' };
  if (typeof Notification === 'undefined') return;
  if (Notification.permission === 'granted') {
    new Notification('PC Dashboard — Alerte ' + (label[metric] || metric), {
      body: valStr + ' — seuil ' + fmtPct(threshold, 0) + ' dépassé',
      icon: '/icon-192.png',
      tag: 'pc-dashboard-alert-' + metric,
      renotify: false
    });
  } else if (Notification.permission === 'default') {
    try { Notification.requestPermission(); } catch (e) { /* geste utilisateur requis */ }
  }
}
function renderAlertBanner(lines) {
  const banner = $('#alertBanner');
  if (!banner) return;
  if (!lines.length) { state.alertBannerDismissed = false; banner.classList.add('hidden'); return; }
  if (state.alertBannerDismissed) return;
  banner.classList.add('warn');
  banner.innerHTML = '<span>' + esc(lines.map(function (l) { return l.text; }).join('  ·  ')) + '</span>' +
    '<button class="icon-btn" type="button" id="alertDismiss" aria-label="Masquer les alertes" title="Masquer">' +
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>' +
    '</button>';
}
function formatUptime(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return '—';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  return h > 0 ? h + ' h ' + String(m).padStart(2, '0') + ' min' : m + ' min ' + Math.floor(n % 60) + ' s';
}
function updateInfoRail(s, cpu, ram, gpu, net, cores) {
  const set = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  set('infoCpu', state.static.cpu.name || '—');
  set('infoCores', (cores ? cores + ' cœurs' : '—') + (state.static.cpu.speedMax ? ' · ' + state.static.cpu.speedMax.toFixed(1).replace('.', ',') + ' GHz max' : ''));
  set('infoGpu', gpu.model ? (gpu.vendor ? gpu.vendor + ' · ' : '') + gpu.model : 'GPU non détecté');
  set('infoVram', (gpu.vramUsed != null ? fmtBytes(gpu.vramUsed) : '—') + (gpu.vramTotal != null ? ' / ' + fmtBytes(gpu.vramTotal) : ''));
  set('infoTemp', (cpu.temp != null ? 'CPU ' + Number(cpu.temp).toFixed(1).replace('.', ',') + ' °C' : 'CPU n/d') +
    (gpu.temp != null ? ' · GPU ' + Number(gpu.temp).toFixed(0) + ' °C' : ''));
  set('infoUptime', formatUptime(s.uptimeSec));
  set('infoIfaces', net.filter(n => (n.rxSec || 0) > 0 || (n.txSec || 0) > 0).length + ' / ' + net.length);
  set('osBadge', state.static.osLabel || 'Windows');
}
function pushHistory(cpuUsage, ramPercent, up, down, gpuLoad) {
  const h = state.history;
  if (!Number.isFinite(Number(cpuUsage)) && !Number.isFinite(Number(ramPercent))) return;
  h.labels.push(new Date().toLocaleTimeString('fr-FR', { hour12: false }));
  h.cpu.push(Number(cpuUsage) || 0);
  h.ram.push(Number(ramPercent) || 0);
  h.gpu.push(Number.isFinite(Number(gpuLoad)) ? Number(gpuLoad) : 0);
  h.up.push(Math.round((Number(up) || 0) / 1024));
  h.down.push(Math.round((Number(down) || 0) / 1024));
  while (h.labels.length > state.MAX_POINTS) {
    h.labels.shift(); h.cpu.shift(); h.ram.shift(); h.gpu.shift(); h.up.shift(); h.down.shift();
  }
  if (state.historyMode) {
    state.chartPoints.labels.push(h.labels[h.labels.length - 1]);
    state.chartPoints.cpu.push(h.cpu[h.cpu.length - 1]);
    state.chartPoints.ram.push(h.ram[h.ram.length - 1]);
    state.chartPoints.gpu.push(h.gpu[h.gpu.length - 1]);
    state.chartPoints.up.push(h.up[h.up.length - 1]);
    state.chartPoints.down.push(h.down[h.down.length - 1]);
    while (state.chartPoints.labels.length > state.historyMax) {
      state.chartPoints.labels.shift(); state.chartPoints.cpu.shift(); state.chartPoints.ram.shift();
      state.chartPoints.gpu.shift(); state.chartPoints.up.shift(); state.chartPoints.down.shift();
    }
    renderChartsFromPoints();
  } else {
    updateCharts();
  }
}
function renderChartsFromPoints() {
  const p = state.chartPoints;
  for (const key of ['cpu', 'ram', 'gpu', 'net']) {
    const c = state.charts[key];
    if (!c) continue;
    const ds = c.data.datasets;
    if (key === 'net') { ds[0].data = p.down; ds[1].data = p.up; }
    else ds[0].data = p[key];
    c.data.labels = p.labels;
    c.update('none');
  }
}
async function loadHistory(period) {
  try {
    const r = await api('/monitoring/history?period=' + encodeURIComponent(period));
    const pts = Array.isArray(r && r.points) ? r.points : [];
    if (!pts.length) { state.historyMode = null; syncPeriodUI(); return; }
    state.historyMode = period;
    state.historyMax = { '10m': 600, '1h': 3600, '24h': 1440 }[period] || 600;
    state.chartPoints = { labels: [], cpu: [], ram: [], gpu: [], up: [], down: [] };
    for (const pt of pts) {
      state.chartPoints.labels.push(pt.t || '');
      state.chartPoints.cpu.push(pt.cpu != null ? pt.cpu : 0);
      state.chartPoints.ram.push(pt.ram != null ? pt.ram : 0);
      state.chartPoints.gpu.push(pt.gpu != null ? pt.gpu : 0);
      state.chartPoints.up.push(pt.up != null ? pt.up : 0);
      state.chartPoints.down.push(pt.down != null ? pt.down : 0);
    }
    renderChartsFromPoints();
  } catch (e) { state.historyMode = null; }
  syncPeriodUI();
}
function syncPeriodUI() {
  $$('#chartPeriod .sort-chip').forEach(function (chip) { chip.classList.toggle('active', chip.dataset.period === state.historyMode); });
}
function renderNetTable(net) {
  const tbody = $('#netBody');
  if (!net.length) { tbody.innerHTML = '<tr><td colspan="3" class="muted">Aucune interface active.</td></tr>'; return; }
  tbody.innerHTML = net.map(n =>
    '<tr><td title="' + esc(n.iface) + '">' + esc(n.iface) + '</td><td class="net-down">' + esc(fmtRate(n.rxSec)) + '</td><td class="net-up">' + esc(fmtRate(n.txSec)) + '</td></tr>'
  ).join('');
}
function renderDisks(disks) {
  if (!disks.length) return;
  const signature = JSON.stringify(disks.map(d => [d.device, d.size, d.used]));
  if (signature === state.disksSignature) return;
  state.disksSignature = signature;
  $('#disksBody').innerHTML = disks.map(d => {
    const pct = d.usePercent != null ? Number(d.usePercent) : (d.size ? (Number(d.used) / Number(d.size)) * 100 : null);
    return '<tr><td class="mono" title="' + esc(d.device) + '">' + esc(d.device) + '</td>' +
      '<td class="hide-sm">' + esc(d.type || d.fs || '—') + '</td>' +
      '<td><span class="disk-bar"><i></i></span> ' +
      esc(fmtBytes(d.used)) + ' / ' + esc(fmtBytes(d.size)) + ' (' + esc(fmtPct(pct, 1)) + ')</td>' +
      '<td>' + esc(fmtBytes(d.free)) + '</td></tr>';
  }).join('');
  $('#disksBody').querySelectorAll('.disk-bar i').forEach((el, i) => {
    const d = disks[i];
    const pct = d.usePercent != null ? Number(d.usePercent) : (d.size ? (Number(d.used) / Number(d.size)) * 100 : null);
    const safe = Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0;
    el.style.width = safe + '%';
  });
}

function renderStatic() {
  const st = state.static;
  if (st.hostname) {
    $('#hostChip').textContent = st.hostname;
    $('#heroHost').textContent = st.hostname;
  }
  renderDisks(st.disks);
  const gpuList = st.gpu.length ? st.gpu : [];
  const gpu = gpuList[0] || {};
  const cpu = st.cpu || {};
  $('#gpuModel').textContent = gpu.model ? (gpu.vendor ? gpu.vendor + ' · ' : '') + gpu.model : 'GPU non détecté';
  $('#gpuSub').textContent = 'VRAM : ' + (gpu.vramUsed != null ? fmtBytes(gpu.vramUsed) : '—') +
    (gpu.vramTotal != null ? ' / ' + fmtBytes(gpu.vramTotal) : '') +
    ' · Temp : ' + (gpu.temp != null ? Number(gpu.temp).toFixed(0) + ' °C' : 'n/d');
  $('#cpuTemp').textContent = cpu.temp != null ? 'Température : ' + Number(cpu.temp).toFixed(1).replace('.', ',') + ' °C' : 'Température : capteur indisponible';
  $('#infoCpu').textContent = cpu.name || '—';
  $('#infoCores').textContent = (cpu.cores ? cpu.cores + ' cœurs' : '—') +
    (cpu.speedMax ? ' · ' + Number(cpu.speedMax).toFixed(1).replace('.', ',') + ' GHz max' : '');
  $('#infoGpu').textContent = gpu.model ? (gpu.vendor ? gpu.vendor + ' · ' : '') + gpu.model : 'GPU non détecté';
  $('#infoVram').textContent = (gpu.vramUsed != null ? fmtBytes(gpu.vramUsed) : '—') +
    (gpu.vramTotal != null ? ' / ' + fmtBytes(gpu.vramTotal) : '');
  $('#infoTemp').textContent = cpu.temp != null ? 'CPU ' + Number(cpu.temp).toFixed(1).replace('.', ',') + ' °C' : 'CPU n/d';
  $('#infoUptime').textContent = '—';
  $('#infoIfaces').textContent = '— / —';
  $('#osBadge').textContent = st.osLabel || 'Windows';
}
async function fetchMonitoringOnce() {
  try {
    const s = await api('/monitoring');
    if (s) renderStats(s);
  } catch (e) { /* le WS prendra le relais ; l'erreur s'affichera via le statut de connexion */ }
}

/* ---------- graphiques (axe catégorie : aucun adaptateur requis) ---------- */
function chartOptions(yTitle, max100) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false },
      tooltip: { backgroundColor: '#1c2733', titleColor: '#e5eef7', bodyColor: '#e5eef7', padding: 10, displayColors: true }
    },
    scales: {
      x: { ticks: { color: '#7d8ea3', font: { size: 10 }, maxTicksLimit: 6 }, grid: { color: 'rgba(148,176,206,0.07)' } },
      y: {
        min: 0,
        max: max100 ? 100 : undefined,
        title: { display: true, text: yTitle, color: '#7d8ea3', font: { size: 10 } },
        ticks: { color: '#7d8ea3', font: { size: 10 }, maxTicksLimit: 5 },
        grid: { color: 'rgba(148,176,206,0.07)' }
      }
    }
  };
}
function ensureCharts() {
  if (state.charts.cpu || state.charts.failed) return;
  if (typeof window.Chart === 'undefined') {
    if (!state.chartsRetry) {
      let tries = 0;
      state.chartsRetry = setInterval(() => {
        tries += 1;
        if (typeof window.Chart !== 'undefined' || tries > 20) {
          clearInterval(state.chartsRetry);
          state.chartsRetry = null;
          if (typeof window.Chart !== 'undefined') initCharts();
          else { state.charts.failed = true; $('#chartsUnavailable').classList.remove('hidden'); }
        }
      }, 300);
    }
    return;
  }
  initCharts();
}
function initCharts() {
  if (typeof window.Chart === 'undefined') return;
  window.Chart.defaults.font.family = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
  const h = state.history;
  const base = { tension: 0.35, pointRadius: 0, pointHoverRadius: 3, borderWidth: 2 };
  state.charts.cpu = new Chart($('#cpuChart'), {
    type: 'line',
    data: { labels: h.labels, datasets: [Object.assign({}, base, { label: 'CPU %', data: h.cpu, borderColor: '#6ea8ff', backgroundColor: 'rgba(110,168,255,0.14)', fill: true })] },
    options: chartOptions('%', true)
  });
  state.charts.ram = new Chart($('#ramChart'), {
    type: 'line',
    data: { labels: h.labels, datasets: [Object.assign({}, base, { label: 'RAM %', data: h.ram, borderColor: '#ffb454', backgroundColor: 'rgba(255,180,84,0.13)', fill: true })] },
    options: chartOptions('%', true)
  });
  state.charts.gpu = new Chart($('#gpuChart'), {
    type: 'line',
    data: { labels: h.labels, datasets: [Object.assign({}, base, { label: 'GPU %', data: h.gpu, borderColor: '#a78bfa', backgroundColor: 'rgba(167,139,250,0.13)', fill: true })] },
    options: chartOptions('%', true)
  });
  state.charts.net = new Chart($('#netChart'), {
    type: 'line',
    data: {
      labels: h.labels,
      datasets: [
        Object.assign({}, base, { label: 'Réception (Ko/s)', data: h.down, borderColor: '#34d399', backgroundColor: 'rgba(52,211,153,0.12)', fill: true }),
        Object.assign({}, base, { label: 'Envoi (Ko/s)', data: h.up, borderColor: '#f472b6', backgroundColor: 'rgba(244,114,182,0.10)', fill: true })
      ]
    },
    options: chartOptions('Ko/s', false)
  });
  $('#chartsUnavailable').classList.add('hidden');
}
function updateCharts() {
  if (state.historyMode) { renderChartsFromPoints(); renderKpiSparks(); return; }
  for (const key of ['cpu', 'ram', 'gpu', 'net']) {
    const c = state.charts[key];
    if (c) c.update('none');
  }
  renderKpiSparks();
}
let lastSparkAt = 0;
const SPARK_COLORS = {
  dark: { cpu: '#93c5fd', ram: '#fbbf24', gpu: '#c4b5fd', net: '#34d399' },
  light: { cpu: '#1d4ed8', ram: '#b45309', gpu: '#6d28d9', net: '#047857' }
};
function drawSpark(canvas, values, color) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.round(rect.width);
  const h = Math.round(rect.height);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const data = values.filter(v => Number.isFinite(Number(v))).map(Number);
  if (data.length < 2) return;
  const min = Math.min.apply(null, data);
  const max = Math.max.apply(null, data);
  const range = max - min || 1;
  const pad = 3;
  const x = i => (i / (data.length - 1)) * w;
  const y = v => h - pad - ((v - min) / range) * (h - pad * 2);
  const points = data.map((v, i) => [x(i), y(v)]);
  ctx.beginPath();
  ctx.moveTo(0, h);
  points.forEach(p => ctx.lineTo(p[0], p[1]));
  ctx.lineTo(w, h);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, color + '66');
  grad.addColorStop(1, color + '00');
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.beginPath();
  points.forEach((p, i) => i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]));
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();
}
function renderKpiSparks(force) {
  const now = Date.now();
  if (!force && lastSparkAt && now - lastSparkAt < 2000) return;
  lastSparkAt = now;
  const h = state.history;
  const colors = document.documentElement.getAttribute('data-theme') === 'light' ? SPARK_COLORS.light : SPARK_COLORS.dark;
  drawSpark($('#cpuSpark'), h.cpu.slice(-40), colors.cpu);
  drawSpark($('#ramSpark'), h.ram.slice(-40), colors.ram);
  drawSpark($('#gpuSpark'), h.gpu.slice(-40), colors.gpu);
  const combined = h.down.map((v, i) => v + (h.up[i] || 0));
  drawSpark($('#netSpark'), combined.slice(-40), colors.net);
}
window.addEventListener('resize', () => renderKpiSparks(true));
window.addEventListener('load', () => { if (state.appInitialized) ensureCharts(); });

/* ---------- processus ---------- */
function startProcTimer() {
  stopProcTimer();
  if (state.visibilityPaused) return;
  state.procTimer = setInterval(() => { loadProcesses(true); }, 8000);
}
function stopProcTimer() {
  if (state.procTimer) { clearInterval(state.procTimer); state.procTimer = null; }
}
function startMonitoringPoll() {
  stopMonitoringPoll();
  if (state.visibilityPaused) return;
  state.monitoringTimer = setInterval(() => { fetchMonitoringOnce(); }, 3000);
}
function stopMonitoringPoll() {
  if (state.monitoringTimer) { clearInterval(state.monitoringTimer); state.monitoringTimer = null; }
}
async function loadProcesses(silent) {
  const tbody = $('#procBody');
  if (!state.procCache.length) renderProcSkeleton();
  try {
    const list = await api('/processes');
    state.procCache = Array.isArray(list) ? list : [];
    $('#procError').classList.add('hidden');
    renderProcesses();
  } catch (e) {
    const errEl = $('#procError');
    errEl.textContent = 'Impossible de charger les processus : ' + e.message;
    errEl.classList.remove('hidden');
    if (!silent) toast('Erreur processus : ' + e.message, 'error');
    if (!state.procCache.length) tbody.innerHTML = '<tr><td colspan="5" class="muted">Impossible de charger les processus. Vérifiez la connexion au serveur.</td></tr>';
  }
}
const ICON_CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const ICON_FORCE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z"/></svg>';
function renderProcSkeleton() {
  const tbody = $('#procBody');
  if (!tbody) return;
  tbody.innerHTML = Array.from({ length: 6 }, () =>
    '<tr class="skeleton-row" aria-hidden="true">' +
    '<td><span class="sk sk-name"></span></td>' +
    '<td><span class="sk sk-bar"></span></td>' +
    '<td><span class="sk sk-bar"></span></td>' +
    '<td class="hide-sm"><span class="sk sk-line"></span></td>' +
    '<td><span class="sk sk-actions"></span></td>' +
    '</tr>'
  ).join('');
}
function renderProcesses() {
  const q = $('#procSearch').value.trim().toLowerCase();
  const sort = state.procSort;
  const list = state.procCache
    .filter(p => !q || String(p.name).toLowerCase().includes(q))
    .slice()
    .sort((a, b) => {
      if (sort === 'name') return String(a.name).localeCompare(String(b.name));
      return (Number(b[sort]) || 0) - (Number(a[sort]) || 0);
    });
  const maxMem = list.reduce((max, p) => Math.max(max, Number(p.memBytes) || 0), 0) || 1;
  $('#procCount').textContent = state.procCache.length + ' groupes · ' +
    state.procCache.reduce((acc, p) => acc + (Number(p.count) || 0), 0) + ' processus';
  const tbody = $('#procBody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">' + (q ? 'Aucun processus ne correspond à « ' + esc(q) + ' ».' : 'Aucun processus.') + '</td></tr>';
    return;
  }
  tbody.innerHTML = list.map(p => {
    const cpu = Number(p.cpu) || 0;
    const mem = Number(p.memBytes) || 0;
    const pids = esc((p.pids || [p.pid]).join(','));
    const actions = p.protected
      ? '<span class="badge badge-protected" title="Processus système critique : fermeture interdite">protégé</span>'
      : '<div class="row-actions">' +
          '<button class="icon-btn icon-sm" type="button" data-kill="' + pids + '" data-name="' + esc(p.name) + '" data-force="0" title="Fermer" aria-label="Fermer ' + esc(p.name) + '">' + ICON_CLOSE + '</button>' +
          '<button class="icon-btn icon-sm icon-btn-danger" type="button" data-kill="' + pids + '" data-name="' + esc(p.name) + '" data-force="1" title="Forcer la fermeture" aria-label="Forcer la fermeture de ' + esc(p.name) + '">' + ICON_FORCE + '</button>' +
        '</div>';
    return '<tr>' +
      '<td class="proc-name"><span class="proc-title" title="' + esc(p.name) + '">' + esc(p.name) + '</span></td>' +
      '<td><div class="metric-cell"><span class="metric-value">' + esc(fmtPct(cpu, 1)) + '</span>' +
        '<span class="mini-bar"><i class="' + (cpu >= 90 ? 'crit' : cpu >= 75 ? 'warn' : '') + '"></i></span></div></td>' +
      '<td><div class="metric-cell"><span class="metric-value">' + esc(fmtBytes(mem)) + '</span>' +
        '<span class="mini-bar ram"><i></i></span></div></td>' +
      '<td class="hide-sm mono">' + esc(p.count) + '</td>' +
      '<td>' + actions + '</td></tr>';
  }).join('');
  tbody.querySelectorAll('tr').forEach((row, i) => {
    const p = list[i];
    const cpu = Number(p.cpu) || 0;
    const mem = Number(p.memBytes) || 0;
    const cpuBar = row.querySelector('.mini-bar:not(.ram) i');
    const ramBar = row.querySelector('.mini-bar.ram i');
    if (cpuBar) cpuBar.style.width = Math.max(0, Math.min(100, cpu)) + '%';
    if (ramBar) ramBar.style.width = Math.max(0, Math.min(100, (mem / maxMem) * 100)) + '%';
  });
}
function syncSortUI() {
  $$('#procSort .sort-chip').forEach(c => c.classList.toggle('active', c.dataset.sort === state.procSort));
  $$('#tab-processes th[data-sort]').forEach(th => {
    const active = th.dataset.sort === state.procSort;
    th.setAttribute('aria-sort', active ? 'ascending' : 'none');
    const ind = th.querySelector('.sort-ind');
    if (ind) ind.textContent = active ? '↑' : '↕';
  });
}
$$('#tab-processes th[data-sort]').forEach(th => {
  th.addEventListener('click', () => {
    state.procSort = th.dataset.sort;
    syncSortUI();
    renderProcesses();
  });
});
$('#procBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-kill]');
  if (!btn) return;
  const pids = btn.dataset.kill.split(',').map(Number).filter(Number.isInteger);
  const name = btn.dataset.name;
  const force = btn.dataset.force === '1';
  const ok = await confirmModal({
    title: force ? ('Forcer « ' + name + ' » ?') : ('Fermer « ' + name + ' » ?'),
    message: pids.length + ' processus seront arrêtés' + (force ? ' de force (sans enregistrement).' : '.') + ' Continuer ?',
    confirmLabel: force ? 'Forcer' : 'Fermer',
    danger: force
  });
  if (!ok) return;
  btn.disabled = true;
  let shellPin = null;
  if (force || pids.length > 1) {
    if (!state.shellPinConfigured) {
      toast('SHELL_PIN non configuré : arrêt forcé ou en lot désactivé.', 'error');
      btn.disabled = false;
      return;
    }
    shellPin = await askShellPin('Arrêt ' + (force ? 'forcé' : 'en lot') + ' de ' + pids.length + ' processus. Saisissez le second PIN.');
    if (!shellPin) { btn.disabled = false; return; }
  }
  try {
    const r = await api('/process/kill', { method: 'POST', body: { pids, force, shellPin: shellPin || undefined } });
    toast((r.killed || []).length + ' processus fermé(s).', 'success');
    loadProcesses(true);
  } catch (err) {
    toast(err.message, 'error');
    btn.disabled = false;
  }
});
$('#procSearch').addEventListener('input', renderProcesses);
$('#procRefresh').addEventListener('click', () => loadProcesses(false));
$$('#procSort .sort-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    state.procSort = chip.dataset.sort;
    syncSortUI();
    renderProcesses();
  });
});
syncSortUI();

document.addEventListener('keydown', (e) => {
  const modalOpen = !$('#modal').classList.contains('hidden');
  if (e.key === 'Escape' && modalOpen) { closeModal(false); return; }
  const tag = (e.target.tagName || '').toLowerCase();
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable;
  if (e.key === '/' && !typing && !modalOpen && !$('#tab-processes').classList.contains('hidden')) {
    e.preventDefault();
    const search = $('#procSearch');
    if (search) { search.focus(); search.select(); }
  }
});

/* ---------- onglets ---------- */
const TAB_META = {
  monitoring: ['Monitoring', 'État temps réel de la machine'],
  processes: ['Processus', 'Groupes, ressources et arrêt contrôlé'],
  media: ['Média', 'Lecture système, piste et volume de sortie'],
  kilo: ['Agents IA', 'Prompts, commandes shell et suivi des tâches'],
  actions: ['Actions', 'Alimentation et lancement d\'applications']
};
function switchTab(name) {
  $$('.tab').forEach(t => {
    const active = t.dataset.tab === name;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  for (const panel of ['monitoring', 'processes', 'media', 'kilo', 'actions']) {
    $('#tab-' + panel).classList.toggle('hidden', panel !== name);
  }
  const meta = TAB_META[name] || [];
  const pageTitle = $('#pageTitle');
  const pageSub = $('#pageSub');
  if (pageTitle) {
    const activeTab = $('.tab[data-tab="' + name + '"]:not(.hidden)');
    pageTitle.textContent = (activeTab && activeTab.textContent.trim()) || meta[0] || name;
  }
  if (pageSub) pageSub.textContent = meta[1] || '';
  if (name === 'processes') { loadProcesses(false); startProcTimer(); }
  else stopProcTimer();
  if (name === 'kilo') { loadKiloStatus(); startKiloTimer(); }
  else stopKiloTimer();
  if (name === 'media') { loadMedia(); }
  if (name === 'monitoring') {
    fetchMonitoringOnce();
    ensureCharts();
    renderKpiSparks(true);
    if (!state.ws) startMonitoringPoll();
    else stopMonitoringPoll();
    if (!state.historyMode) { state.historyMode = '10m'; loadHistory('10m'); syncPeriodUI(); }
    else renderChartsFromPoints();
  }
  else stopMonitoringPoll();
  window.scrollTo({ top: 0 });
}
$$('.tab').forEach(tab => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));
$$('#chartPeriod .sort-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    state.historyMode = chip.dataset.period;
    syncPeriodUI();
    loadHistory(chip.dataset.period);
  });
});

/* ---------- média / volume ---------- */
let volumeDebounce = null;
let mediaPollTimer = null;
function renderMedia(data) {
  if (!data) return;
  const title = $('#mediaTitle');
  const artist = $('#mediaArtist');
  const icon = $('#mediaPlayPauseIcon');
  const primaryBtn = $('#mediaPlayPauseBtn');
  const artwork = $('#mediaArtwork');
  const empty = $('#mediaEmpty');
  const stateBadge = $('#mediaStateBadge');
  const playState = $('#mediaPlayState');
  const prevState = $('#mediaPrevState');
  const nextState = $('#mediaNextState');
  const footState = $('#mediaState');

  const setText = (el, value) => { if (el) el.textContent = value == null ? '—' : value; };

  if (!data.ok) {
    title.textContent = 'Aucune application média détectée';
    title.style.display = 'block';
    artist.style.display = 'none';
    artwork.style.display = 'none';
    icon.style.display = 'grid';
    icon.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l13 8-13 8z"/></svg>';
    primaryBtn.dataset.action = 'playpause';
    primaryBtn.setAttribute('aria-label', 'Lecture');
    $$('.media-btn[data-action="next"]').forEach(b => b.disabled = true);
    $$('.media-btn[data-action="prev"]').forEach(b => b.disabled = true);
    setText(stateBadge, 'Aucune session');
    setText(playState, 'Aucune session');
    setText(prevState, '—');
    setText(nextState, '—');
    setText(footState, 'Aucune session');
    if (empty) empty.classList.remove('hidden');
    return;
  }

  if (empty) empty.classList.add('hidden');
  if (data.title) { title.textContent = data.title; title.style.display = 'block'; }
  else { title.textContent = 'Contrôle média Windows'; title.style.display = 'block'; }
  if (data.artist) { artist.textContent = data.artist; artist.style.display = 'block'; }
  else { artist.style.display = 'none'; }
  const thumb = safeImageSrc(data.thumbnail);
  if (thumb) {
    artwork.src = thumb;
    artwork.style.display = 'block';
    icon.style.display = 'none';
  } else {
    artwork.removeAttribute('src');
    artwork.style.display = 'none';
    icon.style.display = 'grid';
  }
  const isPlaying = data.status === 'Playing';
  primaryBtn.dataset.action = isPlaying ? 'pause' : 'playpause';
  primaryBtn.setAttribute('aria-label', isPlaying ? 'Pause' : 'Lecture');
  icon.innerHTML = isPlaying
    ? '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l13 8-13 8z"/></svg>';
  $$('.media-btn[data-action="next"]').forEach(b => b.disabled = !data.controls?.next);
  $$('.media-btn[data-action="prev"]').forEach(b => b.disabled = !data.controls?.prev);
  const stateLabel = isPlaying ? 'En lecture' : 'En pause';
  setText(stateBadge, stateLabel);
  setText(playState, data.status || '—');
  setText(prevState, data.controls?.prev ? 'Disponible' : 'Indisponible');
  setText(nextState, data.controls?.next ? 'Disponible' : 'Indisponible');
  setText(footState, stateLabel);
}
function setVolumeFill(value) {
  const slider = $('#volumeSlider');
  if (!slider) return;
  const pct = Math.max(0, Math.min(100, Number(value) || 0));
  slider.style.setProperty('--volume', pct + '%');
}
function renderVolume(data) {
  if (!data) return;
  if (Number.isFinite(Number(data.volume))) {
    const value = Math.round(Number(data.volume));
    $('#volumeSlider').value = String(value);
    $('#volumeLabel').textContent = value + ' %';
    setVolumeFill(value);
  }
  if (typeof data.muted === 'boolean') {
    const muteBtn = $('#volumeMute');
    muteBtn.classList.toggle('active', data.muted);
    muteBtn.setAttribute('aria-label', data.muted ? 'Rétablir le son' : 'Couper le son');
    const volInfo = $('#mediaVolumeInfo');
    const mutedInfo = $('#mediaMutedInfo');
    if (volInfo) volInfo.textContent = ($('#volumeSlider').value || '0') + ' %';
    if (mutedInfo) mutedInfo.textContent = data.muted ? 'Muet' : 'Actif';
  }
}
async function loadMedia() {
  try {
    const r = await api('/media', { method: 'POST', body: { action: 'get' } });
    renderMedia(r);
    renderVolume(await api('/media', { method: 'POST', body: { action: 'getvol' } }));
  } catch (e) {
    const empty = $('#mediaEmpty');
    if (empty) {
      empty.classList.remove('hidden');
      const strong = empty.querySelector('strong');
      const span = empty.querySelector('span');
      if (strong) strong.textContent = 'Média indisponible';
      if (span) span.textContent = e.message;
    }
  }
}
function startMediaPoll() {
  if (mediaPollTimer) return;
  if (state.visibilityPaused) return;
  loadMedia();
  mediaPollTimer = setInterval(loadMedia, 5000);
}
function stopMediaPoll() {
  if (mediaPollTimer) { clearInterval(mediaPollTimer); mediaPollTimer = null; }
}
$$('.media-btn').forEach(btn => {
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const r = await api('/media', { method: 'POST', body: { action: btn.dataset.action } });
      if (r && r.status) renderMedia(r);
      if (r && typeof r.volume === 'number') renderVolume(r);
      if (r && typeof r.muted === 'boolean') renderVolume(r);
    } catch (e) { toast('Média : ' + e.message, 'error'); }
    finally { btn.disabled = false; }
  });
});
$('#volumeSlider').addEventListener('input', (e) => {
  const value = Number(e.target.value);
  $('#volumeLabel').textContent = value + ' %';
  setVolumeFill(value);
  clearTimeout(volumeDebounce);
  volumeDebounce = setTimeout(async () => {
    try {
      const r = await api('/media', { method: 'POST', body: { action: 'setvol', value } });
      renderVolume(r);
    } catch (err) { toast('Volume : ' + err.message, 'error'); }
  }, 250);
});
$('#volumeMute').addEventListener('click', async () => {
  try {
    const r = await api('/media', { method: 'POST', body: { action: 'toggle-mute' } });
    renderVolume(r);
    toast(r.muted ? 'Son coupé.' : 'Son rétabli.', 'success');
  } catch (e) { toast('Volume : ' + e.message, 'error'); }
});

/* Auto-approbation : l'avertissement suit l'état réel de la case. */
if ($('#kiloAuto')) {
  const syncAuto = () => {
    const on = $('#kiloAuto').checked;
    const warn = $('#autoWarning');
    const row = $('#autoApproveRow');
    if (warn) warn.classList.toggle('hidden', !on);
    if (row) row.classList.toggle('is-on', on);
  };
  $('#kiloAuto').addEventListener('change', syncAuto);
  syncAuto();
}

/* Raccourcis : Ctrl+Entrée sur les zones de saisie, clavier média. */
const kiloPromptEl = $('#kiloPrompt');
if (kiloPromptEl) {
  kiloPromptEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runAgentPrompt();
    }
  });
}
const kiloCmdInputEl = $('#kiloCmdInput');
if (kiloCmdInputEl) {
  kiloCmdInputEl.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runKiloCommand(kiloCmdInputEl.value, Number($('#kiloCmdTimeout').value), true);
    }
  });
}
document.addEventListener('keydown', (e) => {
  if ($('#tab-media').classList.contains('hidden')) return;
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
  if (e.code === 'Space') {
    e.preventDefault();
    const btn = $('#mediaPlayPauseBtn');
    if (btn && !btn.disabled) btn.click();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    const btn = $('.media-btn[data-action="prev"]');
    if (btn && !btn.disabled) btn.click();
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    const btn = $('.media-btn[data-action="next"]');
    if (btn && !btn.disabled) btn.click();
  } else if (e.key === 'm' || e.key === 'M') {
    e.preventDefault();
    const btn = $('#volumeMute');
    if (btn) btn.click();
  }
});

/* ---------- kilo distant : prompts + commandes shell ---------- */
const JOB_STATUS_LABELS = { running: 'En cours', done: 'Terminé', error: 'Erreur', stopped: 'Arrêté' };

async function loadKiloStatus() {
  const el = $('#kiloCliInfo');
  try {
    const r = await api('/kilo/status');
    if (r && r.installed) {
      el.classList.remove('warn');
      el.textContent = 'CLI Kilo détectée sur le PC' + (r.version ? ' (v' + r.version + ')' : '') + '. Les tâches tournent dans le projet sélectionné.';
    } else {
      el.classList.add('warn');
      el.textContent = 'CLI Kilo introuvable sur le PC : installez-la avec « npm install -g @kilocode/cli ».';
    }
  } catch (e) {
    el.classList.add('warn');
    el.textContent = 'Impossible de vérifier la CLI Kilo sur le PC.';
  }
}

function initAgentSelect() {
  const box = $('#agentSelect');
  const info = $('#agentSettings');
  if (!box) return;
  box.querySelectorAll('.sort-chip[data-agent]').forEach(chip => {
    chip.addEventListener('click', () => {
      box.querySelectorAll('.sort-chip[data-agent]').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
      state.selectedAgent = chip.dataset.agent;
      const labels = { kilo: 'Kilo (local)', claude: 'Claude (API)', cline: 'Cline (VS Code)', custom: 'Personnalisé' };
      info.textContent = 'Agent sélectionné : ' + (labels[state.selectedAgent] || state.selectedAgent);
      const isKilo = state.selectedAgent === 'kilo';
      $('#kiloSendBtn').textContent = isKilo ? 'Envoyer à Kilo' : 'Envoyer à ' + (labels[state.selectedAgent] || state.selectedAgent);
    });
  });
}

function fmtJobTime(job) {
  const start = new Date(job.startedAt);
  const heure = start.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  if (job.endedAt) return heure + ' · ' + Math.max(0, Math.round((job.endedAt - job.startedAt) / 1000)) + ' s';
  return heure + ' · depuis ' + Math.max(0, Math.round((Date.now() - job.startedAt) / 1000)) + ' s';
}

function renderKiloJobs(list) {
  const sig = list.map(j => [j.id, j.status, j.exitCode, (j.output || '').length].join(':')).join('|');
  if (sig === state.kiloSig) return;
  state.kiloSig = sig;
  const box = $('#kiloJobs');
  const scrolls = new Map();
  box.querySelectorAll('.job-output').forEach(pre => {
    const nearBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 80;
    scrolls.set(pre.dataset.job, { top: pre.scrollTop, nearBottom });
  });
  box.replaceChildren();
  $('#kiloJobsEmpty').classList.toggle('hidden', list.length > 0);
  for (const job of list) {
    const card = document.createElement('div');
    card.className = 'job';
    const head = document.createElement('div');
    head.className = 'job-head';
    const badge = document.createElement('span');
    badge.className = 'job-badge';
    badge.textContent = job.type === 'prompt' ? 'Prompt Kilo' : 'Commande';
    const status = document.createElement('span');
    status.className = 'job-status';
    status.dataset.status = job.status;
    status.textContent = (JOB_STATUS_LABELS[job.status] || job.status) +
      (job.status === 'error' && job.exitCode != null ? ' (code ' + job.exitCode + ')' : '');
    const time = document.createElement('span');
    time.className = 'job-time';
    time.textContent = fmtJobTime(job);
    const label = document.createElement('span');
    label.className = 'job-label';
    label.textContent = job.label || '';
    head.append(badge, status, time, label);
    const pre = document.createElement('pre');
    pre.className = 'job-output';
    pre.dataset.job = job.id;
    pre.textContent = job.output || (job.status === 'running' ? 'En attente de sortie…' : '(aucune sortie)');
    card.append(head, pre);
    if (job.status === 'running') {
      const stopBtn = document.createElement('button');
      stopBtn.className = 'danger-btn job-stop';
      stopBtn.textContent = 'Arrêter la tâche';
      stopBtn.addEventListener('click', async () => {
        stopBtn.disabled = true;
        try {
          await api('/kilo/jobs/' + encodeURIComponent(job.id) + '/stop', { method: 'POST', body: {} });
          toast('Arrêt de la tâche demandé.', 'warn');
          state.kiloSig = '';
          loadKiloJobs();
        } catch (e) { toast('Arrêt : ' + e.message, 'error'); stopBtn.disabled = false; }
      });
      card.appendChild(stopBtn);
    }
    box.appendChild(card);
    const saved = scrolls.get(job.id);
    if (saved) pre.scrollTop = saved.nearBottom ? pre.scrollHeight : saved.top;
    else pre.scrollTop = pre.scrollHeight;
  }
}

async function loadKiloJobs() {
  try {
    const list = await api('/kilo/jobs');
    if (Array.isArray(list)) renderKiloJobs(list);
  } catch (e) { /* polling silencieux : la déconnexion est signalée par la pastille */ }
}

async function loadProjects() {
  try {
    const r = await api('/projects');
    state.projects = r.projects || [];
    const sel = $('#projectSelect');
    if (!sel) return;
    sel.innerHTML = state.projects.map(p =>
      '<option value="' + esc(p.id) + '"' + (p.default ? ' selected' : '') + '>' + esc(p.name) + ' (' + esc(p.path) + ')</option>'
    ).join('');
    state.selectedProjectId = state.projects.find(p => p.default)?.id || state.projects[0]?.id || null;
    sel.addEventListener('change', () => { state.selectedProjectId = sel.value; });
  } catch (e) { /* silencieux */ }
}

async function loadConfig() {
  try {
    const r = await api('/config');
    state.cfg = { theme: r.theme || {}, ui: r.ui || {} };
    state.inactivityLockMinutes = Number(r.inactivityLockMinutes || 0);
    state.shellPinConfigured = Boolean(r.shellPinConfigured);
    state.screenshotEnabled = Boolean(r.screenshot && r.screenshot.enabled === true);
    const screenshotCard = $('#screenshotCard');
    if (screenshotCard) screenshotCard.classList.toggle('hidden', !state.screenshotEnabled);
    const shellPinWarning = $('#shellPinWarning');
    if (shellPinWarning) shellPinWarning.classList.toggle('hidden', state.shellPinConfigured);
    applyTheme(state.cfg.theme);
    applyUI(state.cfg.ui);
    startInactivityTimer();
  } catch (e) { /* silencieux */ }
}

function applyTheme(t) {
  if (!t || typeof t !== 'object') return;
  const root = document.documentElement;
  const isLight = root.getAttribute('data-theme') === 'light';
  if (isLight) {
    ['--ac','--crit','--ok','--warn'].forEach((name) => root.style.removeProperty(name));
  } else {
    if (t.accent) root.style.setProperty('--ac', t.accent);
    if (t.danger) root.style.setProperty('--crit', t.danger);
    if (t.green) root.style.setProperty('--ok', t.green);
    if (t.orange) root.style.setProperty('--warn', t.orange);
  }
  if (t.brand) {
    $$('.brand').forEach(b => { b.textContent = t.brand; });
    document.title = t.brand + ' — Dashboard';
  }
}

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}
function updateThemeButtons() {
  const light = currentTheme() === 'light';
  const meta = document.getElementById('themeColor');
  if (meta) meta.setAttribute('content', light ? '#f2f5f9' : '#0b0e14');
  $$('[data-theme-toggle]').forEach(btn => {
    const label = light ? 'Passer en thème sombre' : 'Passer en thème clair';
    btn.setAttribute('aria-pressed', light ? 'true' : 'false');
    btn.setAttribute('aria-label', label);
    btn.title = label;
  });
}
function applyThemePreference() {
  let theme = null;
  try { theme = localStorage.getItem('pc_dashboard_theme'); } catch (e) { /* stockage bloqué */ }
  if (theme !== 'light' && theme !== 'dark') {
    theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.setAttribute('data-theme', theme);
  updateThemeButtons();
}
function toggleTheme() {
  const next = currentTheme() === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('pc_dashboard_theme', next); } catch (e) { /* stockage bloqué */ }
  updateThemeButtons();
  if (state.cfg && state.cfg.theme) applyTheme(state.cfg.theme);
  renderKpiSparks(true);
}
$$('[data-theme-toggle]').forEach(btn => btn.addEventListener('click', toggleTheme));
applyThemePreference();

function applyUI(ui) {
  if (!ui || typeof ui !== 'object') return;
  const tabs = ui.tabs || {};
  $$('.tab').forEach(tab => {
    const id = tab.dataset.tab;
    const t = tabs[id];
    if (t && t.enabled === false) {
      tab.classList.add('hidden');
    } else if (t && t.label) {
      tab.textContent = t.label;
    }
  });
  // masquer les panneaux d'onglets désactivés
  for (const id of ['monitoring', 'processes', 'media', 'kilo', 'actions']) {
    const t = tabs[id];
    const panel = $('#tab-' + id);
    if (panel && t && t.enabled === false) panel.classList.add('hidden');
  }
  // si l'onglet actif est masqué, basculer sur le premier visible
  const active = $$('.tab.active')[0];
  if (active && active.classList.contains('hidden')) {
    const firstVisible = $$('.tab:not(.hidden)')[0];
    if (firstVisible) switchTab(firstVisible.dataset.tab);
  }
}
function startKiloTimer() {
  if (state.kiloTimer) return;
  loadKiloJobs();
  state.kiloTimer = setInterval(loadKiloJobs, 2000);
}
function stopKiloTimer() {
  if (state.kiloTimer) { clearInterval(state.kiloTimer); state.kiloTimer = null; }
}

async function runKiloCommand(command, timeoutSec) {
  const cmd = String(command || '').trim();
  if (!cmd) { toast('Écrivez une commande.', 'warn'); return; }
  const ok = await confirmModal({
    title: 'Exécuter cette commande ?',
    message: '« ' + cmd + ' » sera exécutée en PowerShell dans le projet sélectionné, avec un accès complet à la machine.',
    confirmLabel: 'Exécuter', danger: true
  });
  if (!ok) return;
  if (!state.shellPinConfigured) { toast('SHELL_PIN non configuré : commande shell désactivée.', 'error'); return; }
  const shellPin = await askShellPin('Commande shell : saisissez le second PIN. Il n est pas stocké.');
  if (!shellPin) return;
  try {
    await api('/kilo/command', { method: 'POST', body: { command: cmd, timeoutSec, projectId: state.selectedProjectId || undefined, shellPin } });
    toast('Commande lancée : ' + cmd, 'success');
    state.kiloSig = '';
    loadKiloJobs();
  } catch (e) { toast('Commande : ' + e.message, 'error'); }
}

async function runAgentPrompt() {
  const prompt = $('#kiloPrompt').value.trim();
  if (!prompt) { toast('Écrivez un prompt pour l\'agent.', 'warn'); $('#kiloPrompt').focus(); return; }
  const auto = $('#kiloAuto') && $('#kiloAuto').checked;
  const needsShell = auto || state.selectedAgent === 'kilo';
  if (needsShell && !state.shellPinConfigured) {
    toast('SHELL_PIN non configuré : agent Kilo ou auto-approbation désactivé.', 'error');
    return;
  }
  const body = {
    prompt,
    agent: state.selectedAgent,
    continueSession: $('#kiloContinue') && $('#kiloContinue').checked,
    auto
  };
  if (needsShell) {
    const shellPin = await askShellPin('Agent ' + state.selectedAgent + ' : saisissez le second PIN. Il n est pas stocké.');
    if (!shellPin) return;
    body.shellPin = shellPin;
  }
  const btn = $('#kiloSendBtn');
  btn.disabled = true;
  try {
    await api('/agent/prompt', { method: 'POST', body });
    $('#kiloPrompt').value = '';
    toast('Prompt envoyé à ' + state.selectedAgent + '.', 'success');
    state.kiloSig = '';
    loadKiloJobs();
  } catch (e) { toast('Prompt ' + state.selectedAgent + ' : ' + e.message, 'error'); }
  finally { btn.disabled = false; }
}

$('#kiloSendBtn').addEventListener('click', runAgentPrompt);

$$('.kilo-chip').forEach(chip => {
  chip.addEventListener('click', () => runKiloCommand(chip.dataset.cmd, Number($('#kiloCmdTimeout').value), false));
});
$('#kiloCmdBtn').addEventListener('click', () => runKiloCommand($('#kiloCmdInput').value, Number($('#kiloCmdTimeout').value), true));
$('#kiloCmdInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runKiloCommand($('#kiloCmdInput').value, Number($('#kiloCmdTimeout').value), true);
});

/* ---------- actions système & applications ---------- */
const ACTION_DEFS = {
  lock: { title: 'Verrouiller le PC ?', message: 'La session Windows sera verrouillée immédiatement.', shellPin: true },
  sleep: { title: 'Mettre le PC en veille ?', message: 'Le PC passera en veille. Le dashboard ne répondra plus tant qu\'il dort.', shellPin: true },
  shutdown: { title: 'Éteindre le PC ?', message: 'Arrêt programmé dans 30 secondes. Vous pourrez l\'annuler avec « Annuler l\'arrêt programmé ».', danger: true, shellPin: true },
  restart: { title: 'Redémarrer le PC ?', message: 'Redémarrage programmé dans 30 secondes. Vous pourrez l\'annuler avec « Annuler l\'arrêt programmé ».', danger: true, shellPin: true },
  abort: { title: 'Annuler l\'arrêt ?', message: 'L\'arrêt ou le redémarrage programmé sera annulé.' }
};
$$('.action-btn[data-action]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const def = ACTION_DEFS[btn.dataset.action];
    if (!def) return;
    const ok = await confirmModal({ title: def.title, message: def.message, confirmLabel: def.danger ? 'Oui, exécuter' : 'Confirmer', danger: !!def.danger });
    if (!ok) return;
    if (def.shellPin && !state.shellPinConfigured) {
      toast('SHELL_PIN non configuré : actions destructives désactivées.', 'error');
      return;
    }
    let shellPin = null;
    if (def.shellPin) {
      shellPin = await askShellPin('Action système : saisissez le second PIN. Il n est pas stocké.');
      if (!shellPin) return;
    }
    btn.disabled = true;
    try {
      await api('/action', { method: 'POST', body: { action: btn.dataset.action, shellPin: shellPin || undefined } });
      toast('Action « ' + def.title.replace(' ?', '') + ' » envoyée au PC.', 'success');
    } catch (e) { toast(e.message, 'error'); }
    finally { btn.disabled = false; }
  });
});
async function loadApps() {
  const grid = $('#appsGrid');
  try {
    const apps = await api('/apps');
    if (!Array.isArray(apps) || !apps.length) { grid.innerHTML = '<span class="muted">Aucune application configurée (voir config.json).</span>'; return; }
    grid.innerHTML = apps.map(a =>
      '<button class="app-btn" data-command="' + esc(a.command) + '" data-name="' + esc(a.name) + '">' + esc(a.name) + '</button>'
    ).join('');
  } catch (e) {
    grid.innerHTML = '<span class="muted">Erreur : ' + esc(e.message) + '</span>';
  }
}
$('#appsGrid').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-command]');
  if (!btn) return;
  btn.disabled = true;
  try {
    await api('/apps/launch', { method: 'POST', body: { command: btn.dataset.command } });
    toast('Lancement de « ' + btn.dataset.name + ' »…', 'success');
  } catch (err) { toast(err.message, 'error'); }
  finally { btn.disabled = false; }
});

/* ---------- journal d'audit ---------- */
async function loadAudit() {
  try {
    const r = await api('/audit?limit=100');
    const entries = Array.isArray(r && r.entries) ? r.entries : [];
    renderAudit(entries);
  } catch (e) {
    const tbody = $('#auditBody');
    if (tbody) tbody.innerHTML = '<tr><td colspan="5" class="muted">Impossible de charger le journal : ' + esc(e.message) + '</td></tr>';
  }
}
function renderAudit(entries) {
  const tbody = $('#auditBody');
  if (!tbody) return;
  if (!entries.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">Aucun événement enregistré.</td></tr>';
    return;
  }
  tbody.innerHTML = entries.map(function (e) {
    const time = e.t ? new Date(e.t).toLocaleTimeString('fr-FR', { hour12: false }) : '—';
    const label = {
      login: 'Connexion',
      logout: 'Déconnexion',
      process_kill: 'Arrêt processus',
      action_shutdown: 'Éteindre',
      action_restart: 'Redémarrer',
      action_sleep: 'Veille',
      action_lock: 'Verrouiller',
      kilo_command: 'Commande shell',
      agent_prompt: 'Prompt agent',
      app_launch: 'Lancer application',
      audit_clear: 'Journal vidé'
    }[e.action] || e.action;
    const cls = e.ok ? 'badge-ok' : 'badge-danger';
    const detail = e.meta ? '<span class="mono small-text" title="' + esc(e.meta) + '">' + esc(e.meta) + '</span>' : '—';
    return '<tr>' +
      '<td class="mono small-text">' + esc(time) + '</td>' +
      '<td>' + esc(label) + '</td>' +
      '<td class="mono small-text" title="' + esc(e.target || '') + '">' + esc(e.target || '—') + '</td>' +
      '<td><span class="badge ' + cls + '">' + (e.ok ? 'Succès' : 'Échec') + '</span></td>' +
      '<td>' + detail + '</td>' +
      '</tr>';
  }).join('');
}
$('#auditToggleBtn').addEventListener('click', () => {
  const panel = $('#auditPanel');
  const hidden = !panel.classList.contains('hidden');
  panel.classList.toggle('hidden');
  if (!hidden) loadAudit();
});
$('#auditRefresh').addEventListener('click', loadAudit);

/* ---------- capture d'ecran ---------- */
let screenshotWarningShown = false;
function screenshotWarningDismissed() {
  try { return localStorage.getItem('pc_dashboard_screenshot_warn') === '1'; } catch (e) { return false; }
}
function setScreenshotWarningDismissed() {
  try { localStorage.setItem('pc_dashboard_screenshot_warn', '1'); } catch (e) {}
}
function isImageBlack(dataUrl, threshold) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let black = true;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > threshold || data[i + 1] > threshold || data[i + 2] > threshold) { black = false; break; }
      }
      resolve(black);
    };
    img.onerror = () => resolve(false);
    img.src = dataUrl;
  });
}
async function captureScreenshot() {
  try {
    const warning = $('#screenshotWarning');
    if (!screenshotWarningShown && warning) {
      warning.classList.remove('hidden');
      screenshotWarningShown = true;
      setScreenshotWarningDismissed();
      return;
    }
    const r = await api('/screenshot');
    const imgSrc = safeImageSrc(r.data.image);
    if (!imgSrc) { toast('Capture refusée : format d image non autorisé.', 'error'); return; }
    const img = $('#screenshotImg');
    const result = $('#screenshotResult');
    const blackMsg = $('#screenshotBlackMsg');
    img.src = imgSrc;
    result.classList.remove('hidden');
    blackMsg.classList.add('hidden');
    const black = await isImageBlack(imgSrc, 15);
    if (black) blackMsg.classList.remove('hidden');
    toast('Capture d\'ecran recue.', 'success');
  } catch (e) {
    const msg = e.data && (e.data.message || e.data.error) ? e.data.message || e.data.error : e.message;
    toast('Capture : ' + msg, 'error');
  }
}
$('#screenshotBtn').addEventListener('click', captureScreenshot);

/* ---------- verrouillage par inactivite ---------- */
function resetInactivity() {
  state.lastActivity = Date.now();
}
function startInactivityTimer() {
  stopInactivityTimer();
  const minutes = Number(state.inactivityLockMinutes || 0);
  if (!minutes || state.isLocked) return;
  state.inactivityTimer = setInterval(() => {
    if (Date.now() - state.lastActivity > minutes * 60 * 1000) {
      lockInterface();
    }
  }, 60000).unref();
}
function stopInactivityTimer() {
  if (state.inactivityTimer) { clearInterval(state.inactivityTimer); state.inactivityTimer = null; }
}
function lockInterface() {
  if (state.isLocked) return;
  state.isLocked = true;
  const token = state.token;
  state.lockedToken = token;
  setToken('');
  try { api('/lock', { method: 'POST', auth: false, token }); } catch (e) { /* verrou local de toute façon */ }
  stopRealtime();
  showLockScreen();
  state.lastActivity = Date.now();
}
async function unlockInterface(pin) {
  const token = state.lockedToken || state.token;
  if (!token) {
    $('#lockError').textContent = 'Session indisponible. Rechargez la page et reconnectez-vous.';
    return false;
  }
  try {
    await api('/unlock', { method: 'POST', body: { pin }, token, auth: false });
    state.lockedToken = '';
    setToken(token);
    state.isLocked = false;
    stopInactivityTimer();
    startInactivityTimer();
    initApp({ refresh: true });
    return true;
  } catch (e) {
    if (e.status === 401) {
      state.lockedToken = '';
      setToken('');
      stopRealtime();
      handleAuthExpired('Session expirée ou PIN changé. Reconnectez-vous.');
      return false;
    }
    $('#lockError').textContent = (e.data && (e.data.message || e.data.error)) || 'PIN incorrect.';
    $('#lockPinInput').select();
    return false;
  }
}
$('#lockForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const pin = $('#lockPinInput').value.trim();
  if (!pin) return;
  unlockInterface(pin);
});

function trackActivity() {
  const els = ['mousemove', 'keydown', 'click', 'scroll', 'touchstart'];
  els.forEach(ev => document.addEventListener(ev, resetInactivity, true));
}

/* ---------- initialisation ---------- */
function initApp(opts) {
  const refresh = !!(opts && opts.refresh);
  showAppScreen();
  trackActivity();
  $('#hostChip').textContent = location.hostname + (location.port ? ':' + location.port : '');
  if (state.appInitialized && !refresh) {
    connectWS();
    ensureCharts();
    return;
  }
  state.appInitialized = true;
  loadApps();
  loadProjects();
  loadConfig();
  startMediaPoll();
  initAgentSelect();
  fetchMonitoringOnce();
  connectWS();
  ensureCharts();
  switchTab('monitoring');
}

$('#cpuCoresToggle').addEventListener('click', () => {
  const panel = $('#cpuCoresPanel');
  const btn = $('#cpuCoresToggle');
  panel.classList.toggle('hidden');
  btn.setAttribute('aria-expanded', String(!panel.classList.contains('hidden')));
});

document.addEventListener('click', (e) => {
  const btn = e.target.closest('#alertDismiss');
  if (!btn) return;
  state.alertBannerDismissed = true;
  const banner = $('#alertBanner');
  if (banner) banner.classList.add('hidden');
});

async function boot() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => { /* PWA optionnelle */ });
  }
  if (!state.token) { showScreen('login'); return; }
  /* Token présent : le VALIDER avant d'afficher quoi que ce soit.
     C'est le correctif du bug « j'ai changé le PIN, ça ne met rien » :
     avant, un token mort affichait un dashboard vide sans jamais revenir au PIN. */
  try {
    await api('/me', { auth: false });
    initApp();
  } catch (e) {
    if (e.status === 423) {
      state.lockedToken = state.token;
      setToken('');
      showLockScreen();
      return;
    }
    setToken('');
    showScreen('login');
    const unreachable = /inaccessible/i.test(e.message || '');
    setLoginNotice(unreachable
      ? 'Serveur inactif ou injoignable : démarrez-le sur le PC (npm start), puis saisissez votre PIN. Si vous l\'avez déjà fait, rechargez la page.'
      : 'Votre session a été invalidée (serveur redémarré ou PIN changé sur le PC). Saisissez le nouveau PIN pour vous reconnecter.');
    return;
  }
}
boot();
