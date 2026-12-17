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
  ws: null,
  wsBackoff: 1000,
  wsIntentionalClose: false,
  appInitialized: false,
  charts: {},
  chartsRetry: null,
  history: { labels: [], cpu: [], ram: [], up: [], down: [] },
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
  cfg: { theme: {}, ui: {} }
};
const MAX_WS_BACKOFF = 10000;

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
  return new Promise((resolve) => { modalResolve = resolve; });
}
function closeModal(value) {
  $('#modal').classList.add('hidden');
  if (modalResolve) { modalResolve(value); modalResolve = null; }
}
$('#modalCancel').addEventListener('click', () => closeModal(false));
$('#modalConfirm').addEventListener('click', () => closeModal(true));
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(false); });

/* ---------- écrans / session ---------- */
function showScreen(name) {
  $('#login').classList.toggle('hidden', name !== 'login');
  $('#app').classList.toggle('hidden', name !== 'app');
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
  stopProcTimer();
  stopKiloTimer();
  setConnStatus('off', 'Déconnecté');
}
function handleAuthExpired(message) {
  const wasLoggedIn = state.token || !$('#app').classList.contains('hidden');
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

/* ---------- couche API ---------- */
async function api(path, options) {
  const opts = options || {};
  const headers = Object.assign({}, opts.headers || {});
  if (state.token) headers['X-Session-Token'] = state.token;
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
  try { await api('/logout', { method: 'POST', auth: false }); } catch (e) { /* on nettoie localement quoi qu'il arrive */ }
  setToken('');
  stopRealtime();
  showScreen('login');
  setLoginNotice('Vous êtes déconnecté. À bientôt !');
  $('#pinInput').value = '';
}
$('#logoutBtn').addEventListener('click', logout);

/* ---------- statut connexion temps réel ---------- */
function setConnStatus(kind, label) {
  const pill = $('#connStatus');
  pill.className = 'conn-pill ' + kind;
  $('#connText').textContent = label;
}

/* ---------- WebSocket ---------- */
function connectWS() {
  if (!state.token) return;
  state.wsIntentionalClose = false;
  if (state.ws) { try { state.ws.close(); } catch (e) { /* ignore */ } }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = proto + '//' + location.host + '/ws?token=' + encodeURIComponent(state.token);
  let ws;
  try { ws = new WebSocket(url); } catch (e) { scheduleReconnect(); return; }
  state.ws = ws;
  setConnStatus('connecting', 'Connexion…');
  ws.onopen = () => {
    state.wsBackoff = 1000;
    setConnStatus('connected', 'Temps réel');
    stopMonitoringPoll();
  };
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg && msg.type === 'stats') renderStats(msg);
  };
  ws.onclose = (ev) => {
    if (state.ws === ws) state.ws = null;
    if (state.wsIntentionalClose) return;
    if (ev.code === 1008) {
      handleAuthExpired('La session n\'est plus valide (serveur redémarré ou PIN changé). Saisissez le nouveau PIN.');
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
  if (!document.hidden && state.token && !$('#app').classList.contains('hidden') && !state.ws) connectWS();
});

/* ---------- rendu monitoring ---------- */
function setBar(el, pct) {
  const v = Number(pct);
  el.style.width = (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 0) + '%';
  el.parentElement.classList.toggle('hot', Number.isFinite(v) && v >= 90);
  el.parentElement.classList.toggle('warn-bar', Number.isFinite(v) && v >= 75 && v < 90);
}
function renderStats(s) {
  const cpu = s.cpu || {};
  const ram = s.ram || {};
  const net = Array.isArray(s.net) ? s.net : [];
  const gpuList = Array.isArray(s.gpu) ? s.gpu : [];
  const gpu = gpuList.find(g => g && g.load != null) || gpuList[0] || {};

  $('#cpuValue').textContent = fmtPct(cpu.usage);
  setBar($('#cpuBar'), cpu.usage);
  const cores = cpu.cores || (Array.isArray(cpu.perCore) ? cpu.perCore.length : null);
  $('#cpuSub').textContent = [
    cpu.name || null,
    cores ? cores + ' cœurs' : null,
    cpu.speedMax ? cpu.speedMax.toFixed(1).replace('.', ',') + ' GHz max' : null
  ].filter(Boolean).join(' · ') || 'Chargement…';
  $('#cpuTemp').textContent = cpu.temp != null ? 'Température : ' + Number(cpu.temp).toFixed(1).replace('.', ',') + ' °C' : 'Température : capteur indisponible';

  $('#ramValue').textContent = fmtBytes(ram.used) + ' / ' + fmtBytes(ram.total);
  setBar($('#ramBar'), ram.percent);
  $('#ramSub').textContent = fmtPct(ram.percent, 1) + ' utilisée · ' + fmtBytes(ram.available) + ' libre';
  $('#uptimeSub').textContent = 'Serveur : ' + formatUptime(s.uptimeSec);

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
  $('#netIfaceSub').textContent = 'Interfaces actives : ' + net.filter(n => (n.rxSec || 0) > 0 || (n.txSec || 0) > 0).length + ' / ' + net.length;

  pushHistory(cpu.usage, ram.percent, up, down);
  renderNetTable(net);
  renderDisks(Array.isArray(s.disks) ? s.disks : []);
}
function formatUptime(sec) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return '—';
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  return h > 0 ? h + ' h ' + String(m).padStart(2, '0') + ' min' : m + ' min ' + Math.floor(n % 60) + ' s';
}
function pushHistory(cpuUsage, ramPercent, up, down) {
  const h = state.history;
  if (!Number.isFinite(Number(cpuUsage)) && !Number.isFinite(Number(ramPercent))) return;
  h.labels.push(new Date().toLocaleTimeString('fr-FR', { hour12: false }));
  h.cpu.push(Number(cpuUsage) || 0);
  h.ram.push(Number(ramPercent) || 0);
  h.up.push(Math.round((Number(up) || 0) / 1024));
  h.down.push(Math.round((Number(down) || 0) / 1024));
  while (h.labels.length > state.MAX_POINTS) { h.labels.shift(); h.cpu.shift(); h.ram.shift(); h.up.shift(); h.down.shift(); }
  updateCharts();
}
function renderNetTable(net) {
  const tbody = $('#netBody');
  if (!net.length) { tbody.innerHTML = '<tr><td colspan="3" class="muted">Aucune interface active.</td></tr>'; return; }
  tbody.innerHTML = net.map(n =>
    '<tr><td>' + esc(n.iface) + '</td><td class="net-down">' + esc(fmtRate(n.rxSec)) + '</td><td class="net-up">' + esc(fmtRate(n.txSec)) + '</td></tr>'
  ).join('');
}
function renderDisks(disks) {
  if (!disks.length) return;
  const signature = JSON.stringify(disks.map(d => [d.device, d.size, d.used]));
  if (signature === state.disksSignature) return;
  state.disksSignature = signature;
  $('#disksBody').innerHTML = disks.map(d => {
    const pct = d.usePercent != null ? Number(d.usePercent) : (d.size ? (Number(d.used) / Number(d.size)) * 100 : null);
    return '<tr><td class="mono">' + esc(d.device) + '</td>' +
      '<td class="hide-sm">' + esc(d.type || d.fs || '—') + '</td>' +
      '<td><span class="disk-bar"><i style="width:' + (Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : 0) + '%"></i></span> ' +
      esc(fmtBytes(d.used)) + ' / ' + esc(fmtBytes(d.size)) + ' (' + esc(fmtPct(pct, 1)) + ')</td>' +
      '<td>' + esc(fmtBytes(d.free)) + '</td></tr>';
  }).join('');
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
  for (const key of ['cpu', 'ram', 'net']) {
    const c = state.charts[key];
    if (c) c.update('none');
  }
}
window.addEventListener('load', () => { if (state.appInitialized) ensureCharts(); });

/* ---------- processus ---------- */
function startProcTimer() {
  stopProcTimer();
  state.procTimer = setInterval(() => { loadProcesses(true); }, 5000);
}
function stopProcTimer() {
  if (state.procTimer) { clearInterval(state.procTimer); state.procTimer = null; }
}
function startMonitoringPoll() {
  stopMonitoringPoll();
  state.monitoringTimer = setInterval(() => { fetchMonitoringOnce(); }, 3000);
}
function stopMonitoringPoll() {
  if (state.monitoringTimer) { clearInterval(state.monitoringTimer); state.monitoringTimer = null; }
}
async function loadProcesses(silent) {
  const tbody = $('#procBody');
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
    if (!state.procCache.length) tbody.innerHTML = '<tr><td colspan="5" class="muted">Aucune donnée.</td></tr>';
  }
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
  $('#procCount').textContent = state.procCache.length + ' groupes · ' +
    state.procCache.reduce((acc, p) => acc + (Number(p.count) || 0), 0) + ' processus';
  const tbody = $('#procBody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="muted">' + (q ? 'Aucun processus ne correspond à « ' + esc(q) + ' ».' : 'Aucun processus.') + '</td></tr>';
    return;
  }
  tbody.innerHTML = list.map(p => {
    const action = p.protected
      ? '<span class="chip protected" title="Processus système critique : fermeture interdite">protégé</span>'
      : '<button class="small ghost-btn" data-kill="' + esc((p.pids || [p.pid]).join(',')) + '" data-name="' + esc(p.name) + '" data-force="0">Fermer</button> ' +
        '<button class="small danger-btn" data-kill="' + esc((p.pids || [p.pid]).join(',')) + '" data-name="' + esc(p.name) + '" data-force="1">Forcer</button>';
    return '<tr><td class="proc-name">' + esc(p.name) + '</td>' +
      '<td>' + esc(fmtPct(p.cpu, 1)) + '</td>' +
      '<td>' + esc(fmtBytes(p.memBytes)) + '</td>' +
      '<td class="hide-sm">' + esc(p.count) + '</td>' +
      '<td>' + action + '</td></tr>';
  }).join('');
}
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
  try {
    const r = await api('/process/kill', { method: 'POST', body: { pids, force } });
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
    $$('#procSort .sort-chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    state.procSort = chip.dataset.sort;
    renderProcesses();
  });
});

/* ---------- onglets ---------- */
function switchTab(name) {
  $$('.tab').forEach(t => {
    const active = t.dataset.tab === name;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  for (const panel of ['monitoring', 'processes', 'media', 'kilo', 'actions']) {
    $('#tab-' + panel).classList.toggle('hidden', panel !== name);
  }
  if (name === 'processes') { loadProcesses(false); startProcTimer(); }
  else stopProcTimer();
  if (name === 'kilo') { loadKiloStatus(); startKiloTimer(); }
  else stopKiloTimer();
  if (name === 'media') { loadMedia(); startMediaPoll(); }
  else stopMediaPoll();
  if (name === 'monitoring') { 
    fetchMonitoringOnce(); 
    ensureCharts();
    if (!state.ws) startMonitoringPoll();
    else stopMonitoringPoll();
  }
  else stopMonitoringPoll();
  window.scrollTo({ top: 0 });
}
$$('.tab').forEach(tab => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));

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
  if (data.title) { title.textContent = data.title; title.style.display = 'block'; }
  else { title.textContent = 'Contrôle média Windows'; title.style.display = 'block'; }
  if (data.artist) { artist.textContent = data.artist; artist.style.display = 'block'; }
  else { artist.style.display = 'none'; }
  if (data.thumbnail) {
    artwork.src = data.thumbnail;
    artwork.style.display = 'block';
    icon.style.display = 'none';
  } else {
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
}
function renderVolume(data) {
  if (!data) return;
  if (Number.isFinite(Number(data.volume))) {
    $('#volumeSlider').value = String(Math.round(Number(data.volume)));
    $('#volumeLabel').textContent = Math.round(Number(data.volume)) + ' %';
  }
  if (typeof data.muted === 'boolean') {
    $('#volumeMute').textContent = data.muted ? 'Rétablir le son' : 'Couper le son';
    $('#volumeMute').classList.toggle('active', data.muted);
  }
}
async function loadMedia() {
  try {
    const r = await api('/media', { method: 'POST', body: { action: 'get' } });
    renderMedia(r);
    renderVolume(await api('/media', { method: 'POST', body: { action: 'getvol' } }));
  } catch (e) { /* le slider reste utilisable */ }
}
function startMediaPoll() {
  if (mediaPollTimer) return;
  loadMedia();
  mediaPollTimer = setInterval(loadMedia, 3000);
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
  $('#volumeLabel').textContent = e.target.value + ' %';
  clearTimeout(volumeDebounce);
  volumeDebounce = setTimeout(async () => {
    try {
      const r = await api('/media', { method: 'POST', body: { action: 'setvol', value: Number(e.target.value) } });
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

/* ---------- kilo distant : prompts + commandes shell ---------- */
const JOB_STATUS_LABELS = { running: 'En cours', done: 'Terminé', error: 'Erreur', stopped: 'Arrêté' };

async function loadKiloStatus() {
  const el = $('#kiloCliInfo');
  try {
    const r = await api('/kilo/status');
    if (r && r.installed) {
      el.classList.remove('warn');
      el.textContent = 'CLI Kilo détectée sur le PC' + (r.version ? ' (v' + r.version + ')' : '') + '. Les tâches tournent dans F:\\pc-dashboard.';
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
    applyTheme(state.cfg.theme);
    applyUI(state.cfg.ui);
  } catch (e) { /* silencieux */ }
}

function applyTheme(t) {
  if (!t || typeof t !== 'object') return;
  const root = document.documentElement;
  const map = {
    accent: '--accent', danger: '--danger', green: '--green', orange: '--orange',
    bg: '--bg', card: '--card', border: '--border', muted: '--muted', fg: '--fg'
  };
  for (const [key, varName] of Object.entries(map)) {
    if (t[key]) root.style.setProperty(varName, t[key]);
  }
  // dégradés dérivés
  if (t.accent) root.style.setProperty('--grad-accent', 'linear-gradient(135deg, ' + t.accent + ' 0%, ' + shade(t.accent, -20) + ' 100%)');
  if (t.danger) root.style.setProperty('--grad-danger', 'linear-gradient(135deg, ' + t.danger + ' 0%, ' + shade(t.danger, -20) + ' 100%)');
  if (t.green) root.style.setProperty('--grad-green', 'linear-gradient(135deg, ' + t.green + ' 0%, ' + shade(t.green, -20) + ' 100%)');
  if (t.brand) {
    $$('.brand').forEach(b => { b.textContent = t.brand; });
    document.title = t.brand + ' — Dashboard';
  }
}

function shade(hex, pct) {
  const n = parseInt(hex.replace('#', ''), 16);
  const r = Math.max(0, Math.min(255, ((n >> 16) & 255) + pct * 255 / 100));
  const g = Math.max(0, Math.min(255, ((n >> 8) & 255) + pct * 255 / 100));
  const b = Math.max(0, Math.min(255, (n & 255) + pct * 255 / 100));
  return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}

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

async function runKiloCommand(command, timeoutSec, withConfirm) {
  const cmd = String(command || '').trim();
  if (!cmd) { toast('Écrivez une commande.', 'warn'); return; }
  if (withConfirm) {
    const ok = await confirmModal({
      title: 'Exécuter cette commande ?',
      message: '« ' + cmd + ' » sera exécutée en PowerShell sur le PC, dans F:\\pc-dashboard. Elle a un accès complet à la machine.',
      confirmLabel: 'Exécuter', danger: true
    });
    if (!ok) return;
  }
  try {
    await api('/kilo/command', { method: 'POST', body: { command: cmd, timeoutSec, projectId: state.selectedProjectId || undefined } });
    toast('Commande lancée : ' + cmd, 'success');
    state.kiloSig = '';
    loadKiloJobs();
  } catch (e) { toast('Commande : ' + e.message, 'error'); }
}

async function runAgentPrompt() {
  const prompt = $('#kiloPrompt').value.trim();
  if (!prompt) { toast('Écrivez un prompt pour l\'agent.', 'warn'); $('#kiloPrompt').focus(); return; }
  const btn = $('#kiloSendBtn');
  btn.disabled = true;
  try {
    const body = {
      prompt,
      agent: state.selectedAgent,
      continueSession: $('#kiloContinue') && $('#kiloContinue').checked,
      auto: $('#kiloAuto') && $('#kiloAuto').checked
    };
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
  lock: { title: 'Verrouiller le PC ?', message: 'La session Windows sera verrouillée immédiatement.' },
  sleep: { title: 'Mettre le PC en veille ?', message: 'Le PC passera en veille. Le dashboard ne répondra plus tant qu\'il dort.' },
  shutdown: { title: 'Éteindre le PC ?', message: 'Arrêt programmé dans 30 secondes. Vous pourrez l\'annuler avec « Annuler l\'arrêt programmé ».', danger: true },
  restart: { title: 'Redémarrer le PC ?', message: 'Redémarrage programmé dans 30 secondes. Vous pourrez l\'annuler avec « Annuler l\'arrêt programmé ».', danger: true },
  abort: { title: 'Annuler l\'arrêt ?', message: 'L\'arrêt ou le redémarrage programmé sera annulé.' }
};
$$('.action-btn[data-action]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const def = ACTION_DEFS[btn.dataset.action];
    if (!def) return;
    const ok = await confirmModal({ title: def.title, message: def.message, confirmLabel: def.danger ? 'Oui, exécuter' : 'Confirmer', danger: !!def.danger });
    if (!ok) return;
    btn.disabled = true;
    try {
      await api('/action', { method: 'POST', body: { action: btn.dataset.action } });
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

/* ---------- initialisation ---------- */
function initApp() {
  showScreen('app');
  $('#hostChip').textContent = location.hostname + (location.port ? ':' + location.port : '');
  if (state.appInitialized) {
    connectWS();
    ensureCharts();
    return;
  }
  state.appInitialized = true;
  loadApps();
  loadProjects();
  loadConfig();
  loadVolume();
  initAgentSelect();
  fetchMonitoringOnce();
  connectWS();
  ensureCharts();
  switchTab('monitoring');
}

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
