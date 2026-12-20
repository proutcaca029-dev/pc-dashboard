'use strict';
/* Test fumée bout-en-bout : démarre le serveur sur un port dédié avec un PIN
   de test, puis vérifie login (bon/mauvais PIN, PIN numérique), session,
   monitoring, processus, WebSocket authentifié, volume. Code de sortie != 0 si échec. */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const WebSocket = require('ws');

const PORT = 3199;
const BASE = 'http://127.0.0.1:' + PORT;
const PIN = '98765432';
const SHELL_PIN = 'shell-test-987654';
const auxChildren = [];
let failures = 0;

function check(name, cond, detail) {
  if (cond) console.log('  OK  ' + name);
  else { failures += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function req(method, p, body, token, shellPin) {
  const headers = Object.assign(
    body !== undefined ? { 'Content-Type': 'application/json' } : {},
    token ? { 'X-Session-Token': token } : {}
  );
  if (shellPin) headers['X-Shell-Pin'] = shellPin;
  const res = await fetch(BASE + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  return { status: res.status, data };
}

async function waitHealth(child) {
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (child.exitCode !== null) throw new Error('Le serveur de test s\'est arrêté prématurément (code ' + child.exitCode + ')');
    try { const r = await req('GET', '/api/health'); if (r.status === 200) return; } catch (e) { /* pas encore prêt */ }
    await sleep(300);
  }
  throw new Error('Timeout en attente du serveur de test');
}

async function reqAux(port, method, p, body, token, shellPin) {
  const headers = Object.assign(
    body !== undefined ? { 'Content-Type': 'application/json' } : {},
    token ? { 'X-Session-Token': token } : {}
  );
  if (shellPin) headers['X-Shell-Pin'] = shellPin;
  const res = await fetch('http://127.0.0.1:' + port + p, {
    method, headers, body: body !== undefined ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  return { status: res.status, data };
}

async function waitHealthPort(port, child) {
  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    if (child.exitCode !== null) throw new Error('Serveur auxiliaire arrêté prématurément (code ' + child.exitCode + ')');
    try { const r = await reqAux(port, 'GET', '/api/health'); if (r.status === 200) return; } catch (e) { /* pas encore prêt */ }
    await sleep(300);
  }
  throw new Error('Timeout en attente du serveur auxiliaire');
}

function startAux(extraEnv, port) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    cwd: os.tmpdir(),
    env: Object.assign({}, process.env, { PORT: String(port), HOST: '127.0.0.1', ...extraEnv }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', d => process.stderr.write('[aux!] ' + d));
  return child;
}

function killTree(pid) {
  return new Promise(resolve => {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('exit', () => resolve());
    killer.on('error', () => resolve());
    setTimeout(resolve, 5000);
  });
}

async function main() {
  const cfgPath = path.join(__dirname, '..', 'config.json');
  const originalConfig = fs.readFileSync(cfgPath, 'utf8');
  const serverFile = path.join(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverFile], {
    cwd: os.tmpdir(), /* prouve que le .env est chargé via un chemin absolu */
    env: Object.assign({}, process.env, { PORT: String(PORT), HOST: '127.0.0.1', PIN, SHELL_PIN }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', d => process.stdout.write('[serveur] ' + d));
  child.stderr.on('data', d => process.stderr.write('[serveur!] ' + d));

  const watchdog = setTimeout(async () => {
    console.error('TIMEOUT GLOBAL');
    await killTree(child.pid);
    process.exit(2);
  }, 150000);

  try {
    await waitHealth(child);
    check('health', true);

    const noAuth = await req('GET', '/api/me');
    check('me sans token -> 401', noAuth.status === 401 && noAuth.data && noAuth.data.error === 'non_authentifie', JSON.stringify(noAuth));

    // Fail-closed : toutes les routes /api sensibles exigent un token.
    const protectedCalls = [
      ['GET', '/api/config', undefined],
      ['GET', '/api/projects', undefined],
      ['GET', '/api/audit', undefined],
      ['POST', '/api/kilo/command', { command: 'Write-Output x' }],
      ['POST', '/api/agent/prompt', { prompt: 'x', agent: 'kilo' }],
      ['POST', '/api/action', { action: 'shutdown' }],
      ['POST', '/api/process/kill', { pid: 12345, force: true }],
      ['POST', '/api/apps/launch', { command: 'calc.exe' }],
      ['POST', '/api/screenshot', {}],
      ['POST', '/api/ws/ticket', {}]
    ];
    for (const [m, p, b] of protectedCalls) {
      const r = await req(m, p, b);
      check('auth fail-closed ' + m + ' ' + p + ' -> 401', r.status === 401 && r.data && r.data.error === 'non_authentifie', JSON.stringify(r));
    }
    const unlockNoToken = await req('POST', '/api/unlock', { pin: PIN });
    check('unlock sans token -> 401', unlockNoToken.status === 401, JSON.stringify(unlockNoToken));

    const bad = await req('POST', '/api/login', { pin: '0000' });
    check('login mauvais PIN -> 401 pin_invalide', bad.status === 401 && bad.data.error === 'pin_invalide' &&
      typeof bad.data.attemptsLeft === 'number', JSON.stringify(bad.data));

    const badNum = await req('POST', '/api/login', { pin: 123 });
    check('login PIN numérique faux -> 401 (pas de crash)', badNum.status === 401, JSON.stringify(badNum));

    const good = await req('POST', '/api/login', { pin: PIN });
    check('login bon PIN -> token', good.status === 200 && typeof good.data.token === 'string' && good.data.token.length >= 32, JSON.stringify(good));
    const token = good.data.token;

    const goodNum = await req('POST', '/api/login', { pin: Number(PIN) });
    check('login PIN numérique (JSON number) -> token', goodNum.status === 200 && !!goodNum.data.token, JSON.stringify(goodNum));

    const me = await req('GET', '/api/me', undefined, token);
    check('me avec token -> ok + hostname', me.status === 200 && me.data.ok === true && !!me.data.hostname, JSON.stringify(me.data));

    let mon = null;
    for (let i = 0; i < 40; i++) {
      mon = await req('GET', '/api/monitoring', undefined, token);
      if (mon.status === 200 && mon.data && Array.isArray(mon.data.net) && mon.data.net.length > 0 &&
        mon.data.ram && mon.data.ram.available > 0) break;
      await sleep(500);
    }
    check('monitoring -> 200', mon.status === 200, JSON.stringify(mon));
    if (mon.status === 200) {
      check('monitoring.cpu.usage numérique', typeof mon.data.cpu.usage === 'number');
      check('monitoring.cpu.perCore tableau', Array.isArray(mon.data.cpu.perCore) && mon.data.cpu.perCore.length >= 1);
      check('monitoring.ram.total > 0', mon.data.ram.total > 0);
      check('monitoring.ram.available > 0', mon.data.ram.available > 0);
      check('monitoring.net non vide (worker métriques)', Array.isArray(mon.data.net) && mon.data.net.length > 0);
      check('monitoring.disks tableau', Array.isArray(mon.data.disks));
    }

    const procs = await req('GET', '/api/processes', undefined, token);
    check('processes -> tableau avec pids/memBytes/protected', procs.status === 200 && Array.isArray(procs.data) &&
      procs.data.length > 5 && Array.isArray(procs.data[0].pids) &&
      typeof procs.data[0].memBytes === 'number' && typeof procs.data[0].protected === 'boolean',
      procs.status + ' ' + JSON.stringify(procs.data && procs.data[0]));

    const protectedGroup = (procs.data || []).find(p => p.protected);
    if (protectedGroup) {
      const killProtected = await req('POST', '/api/process/kill', { pids: protectedGroup.pids, force: true }, token, SHELL_PIN);
      check('kill processus protégé -> 403 sans fermer', killProtected.status === 403 && (killProtected.data.killed || []).length === 0, JSON.stringify(killProtected));
    } else {
      check('kill processus protégé (aucun groupe protégé exposé)', false, 'aucun processus marqué protected');
    }
    const killInvalid = await req('POST', '/api/process/kill', { pid: -3 }, token);
    check('kill PID invalide -> 400', killInvalid.status === 400, JSON.stringify(killInvalid));

    // WebSocket : ticket a usage unique (le token de session ne circulate pas dans l'URL)
    const ticketRes = await req('POST', '/api/ws/ticket', {}, token);
    check('ticket WS -> 200 + ticket', ticketRes.status === 200 && ticketRes.data.ok === true && typeof ticketRes.data.ticket === 'string' && ticketRes.data.ticket.length >= 32, JSON.stringify(ticketRes));
    const wsTicket = ticketRes.data.ticket;

    const stats = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?ticket=' + encodeURIComponent(wsTicket));
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(null); }, 12000);
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(String(data));
          if (msg.type === 'stats') { clearTimeout(timer); ws.close(); resolve(msg); }
        } catch (e) { /* ignore */ }
      });
      ws.on('error', () => { clearTimeout(timer); resolve(null); });
    });
    check('WebSocket avec ticket -> stats temps réel', !!stats && typeof stats.cpu.usage === 'number', stats ? JSON.stringify(stats.cpu) : 'aucun message');

    // Ticket a usage unique : la reutilisation est refusee.
    const wsReused = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?ticket=' + encodeURIComponent(wsTicket));
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(false); }, 8000);
      ws.on('close', (code) => { clearTimeout(timer); resolve(code === 1008); });
      ws.on('error', () => { /* le close suit */ });
    });
    check('WebSocket ticket reutilise -> rejet (1008)', wsReused === true);

    // Lock serveur : ferme proprement les sockets du token.
    const lockTicketRes = await req('POST', '/api/ws/ticket', {}, token);
    const lockWsCode = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?ticket=' + encodeURIComponent(lockTicketRes.data.ticket));
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(null); }, 5000);
      ws.on('open', () => {
        ws.on('close', (code) => { clearTimeout(timer); resolve(code); });
        setTimeout(() => {
          req('POST', '/api/lock', {}, token).then(() => {
            setTimeout(() => { try { ws.close(); } catch (e) {} resolve(null); }, 3000);
          });
        }, 300);
      });
      ws.on('error', () => { /* le close suit */ });
    });
    check('lock ferme le WebSocket -> 1008', lockWsCode === 1008, 'code=' + lockWsCode);
    await req('POST', '/api/unlock', { pin: PIN }, token);

    const wsRefused = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws');
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(false); }, 8000);
      ws.on('close', (code) => { clearTimeout(timer); resolve(code === 1008); });
      ws.on('error', () => { /* le close suit */ });
    });
    check('WebSocket sans ticket -> rejeté (1008)', wsRefused === true);

    const originTicket = await req('POST', '/api/ws/ticket', {}, token);
    const wsBadOrigin = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?ticket=' + encodeURIComponent(originTicket.data.ticket), { headers: { Origin: 'http://evil.example' } });
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(null); }, 8000);
      ws.on('close', (code) => { clearTimeout(timer); resolve(code); });
      ws.on('error', () => { /* le close suit */ });
    });
    check('WebSocket Origin evil -> rejeté (1008)', wsBadOrigin === 1008, 'code=' + wsBadOrigin);

    const vol = await req('POST', '/api/media', { action: 'getvol' }, token);
    check('volume réel (CoreAudio) -> 0..100', vol.status === 200 && typeof vol.data.volume === 'number' &&
      vol.data.volume >= 0 && vol.data.volume <= 100, JSON.stringify(vol));

    // Média : test session SMTC. Si aucune session active, on saute les contrôles lecture.
    const mediaGet = await req('POST', '/api/media', { action: 'get' }, token);
    const hasSession = mediaGet.status === 200 && mediaGet.data.ok === true;
    if (hasSession) {
      check('media get -> session active + titre', mediaGet.data.title !== undefined, JSON.stringify(mediaGet.data));
      // pause requiert une lecture active : on s'assure d'etre en lecture avant de mettre en pause
      if (mediaGet.data.status !== 'Playing') {
        const ppForce = await req('POST', '/api/media', { action: 'playpause' }, token);
        check('media playpause (force lecture) -> ok', ppForce.status === 200 && ppForce.data.ok === true, JSON.stringify(ppForce));
      }
      const ps = await req('POST', '/api/media', { action: 'pause' }, token);
      check('media pause -> ok + statut Paused', ps.status === 200 && ps.data.ok === true && ps.data.status === 'Paused', JSON.stringify(ps));
      const pp1 = await req('POST', '/api/media', { action: 'playpause' }, token);
      check('media playpause -> ok', pp1.status === 200 && pp1.data.ok === true, JSON.stringify(pp1));
      const pp2 = await req('POST', '/api/media', { action: 'playpause' }, token);
      check('media playpause (retour) -> ok', pp2.status === 200 && pp2.data.ok === true, JSON.stringify(pp2));
      const next = await req('POST', '/api/media', { action: 'next' }, token);
      check('media next -> ok', next.status === 200 && next.data.ok === true, JSON.stringify(next));
      const prev = await req('POST', '/api/media', { action: 'prev' }, token);
      check('media prev -> ok', prev.status === 200 && prev.data.ok === true, JSON.stringify(prev));
      const volUp = await req('POST', '/api/media', { action: 'volup' }, token);
      check('media volup -> ok + volume', volUp.status === 200 && volUp.data.ok === true &&
        typeof volUp.data.volume === 'number', JSON.stringify(volUp));
      const volDown = await req('POST', '/api/media', { action: 'voldown' }, token);
      check('media voldown -> ok + volume', volDown.status === 200 && volDown.data.ok === true &&
        typeof volDown.data.volume === 'number', JSON.stringify(volDown));
    } else {
      check('media get -> aucune session (test skippé)', !hasSession);
      check('media playpause skipped', true);
      check('media playpause retour skipped', true);
      check('media next skipped', true);
      check('media prev skipped', true);
      check('media volup skipped', true);
      check('media voldown skipped', true);
    }

    const muteOn = await req('POST', '/api/media', { action: 'toggle-mute' }, token);
    check('media toggle-mute -> muted booléen', muteOn.status === 200 && typeof muteOn.data.muted === 'boolean', JSON.stringify(muteOn));
    const muteOff = await req('POST', '/api/media', { action: 'toggle-mute' }, token);
    check('media toggle-mute (retour) -> muted booléen', muteOff.status === 200 && typeof muteOff.data.muted === 'boolean', JSON.stringify(muteOff));

    const badAction = await req('POST', '/api/media', { action: 'inexistante' }, token);
    check('media action inconnue -> 400', badAction.status === 400 && badAction.data.error === 'action_inconnue', JSON.stringify(badAction));

    // Capture d'écran : test direct du script PowerShell (signature PNG, taille reelle).
    try {
      const shotB64 = execFileSync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        path.join(__dirname, '..', 'server', 'screenshot.ps1')
      ], { encoding: 'utf8', timeout: 20000, maxBuffer: 20 * 1024 * 1024 }).trim();
      const shotBuf = Buffer.from(shotB64, 'base64');
      const shotPng = shotBuf.length > 8 && shotBuf[0] === 0x89 && shotBuf[1] === 0x50 &&
        shotBuf[2] === 0x4e && shotBuf[3] === 0x47;
      check('screenshot.ps1 -> PNG valide (>10 Ko)', shotPng && shotBuf.length > 10000, 'bytes=' + shotBuf.length + ' png=' + shotPng);
    } catch (e) {
      check('screenshot.ps1 -> PNG valide (>10 Ko)', false, String(e.message).split('\n')[0]);
    }

    // Kilo distant : statut CLI, validations, job commande réel, arrêt de tâche.
    // (Pas de vrai prompt « kilo run » ici : appel modèle réel, testé à part.)
    const kiloStatus = await req('GET', '/api/kilo/status', undefined, token);
    check('kilo status -> installed booléen', kiloStatus.status === 200 && kiloStatus.data.ok === true &&
      typeof kiloStatus.data.installed === 'boolean', JSON.stringify(kiloStatus.data));

    // Kilo : second PIN obligatoire sur /api/kilo/command (même sans confirm)
    const noCmdNoPin = await req('POST', '/api/kilo/command', { command: 'Write-Output x' }, token);
    check('kilo commande sans second PIN -> 401', noCmdNoPin.status === 401 && noCmdNoPin.data.error === 'shell_pin_requis', JSON.stringify(noCmdNoPin));
    const badShell = await req('POST', '/api/kilo/command', { command: 'Write-Output x' }, token, 'mauvais');
    check('kilo commande second PIN mauvais -> 401', badShell.status === 401 && badShell.data.error === 'shell_pin_invalide', JSON.stringify(badShell));

    const projTraversal = await req('POST', '/api/kilo/command', { command: 'Write-Output x', projectId: '../../..' }, token, SHELL_PIN);
    check('kilo projet inconnu/traversal -> 400 projet_invalide', projTraversal.status === 400 && projTraversal.data.error === 'projet_invalide', JSON.stringify(projTraversal));
    const projAbsolute = await req('POST', '/api/kilo/command', { command: 'Write-Output x', projectId: 'C:\\Windows' }, token, SHELL_PIN);
    check('kilo chemin absolu non configure -> 400', projAbsolute.status === 400 && projAbsolute.data.error === 'projet_invalide', JSON.stringify(projAbsolute));

    const noPrompt = await req('POST', '/api/kilo/prompt', { prompt: '   ' }, token);
    check('kilo prompt sans second PIN -> 401', noPrompt.status === 401 && noPrompt.data.error === 'shell_pin_requis', JSON.stringify(noPrompt));
    const noPromptWithPin = await req('POST', '/api/kilo/prompt', { prompt: '   ' }, token, SHELL_PIN);
    check('kilo prompt vide (avec second PIN) -> 400', noPromptWithPin.status === 400 && noPromptWithPin.data.error === 'prompt_requis', JSON.stringify(noPromptWithPin));

    const noCmd = await req('POST', '/api/kilo/command', { command: '' }, token, SHELL_PIN);
    check('kilo commande vide (avec second PIN) -> 400', noCmd.status === 400 && noCmd.data.error === 'commande_requise', JSON.stringify(noCmd));

    const agentKiloNoPin = await req('POST', '/api/agent/prompt', { prompt: 'x', agent: 'kilo', auto: false }, token);
    check('agent kilo manuel sans second PIN -> 401', agentKiloNoPin.status === 401 && agentKiloNoPin.data.error === 'shell_pin_requis', JSON.stringify(agentKiloNoPin));
    const agentAutoNoPin = await req('POST', '/api/agent/prompt', { prompt: 'x', agent: 'claude', auto: true }, token);
    check('agent auto sans second PIN -> 401', agentAutoNoPin.status === 401 && agentAutoNoPin.data.error === 'shell_pin_requis', JSON.stringify(agentAutoNoPin));
    const agentAutoWithPin = await req('POST', '/api/agent/prompt', { prompt: 'x', agent: 'claude', auto: true }, token, SHELL_PIN);
    check('agent auto avec second PIN passe le gating -> 400 (non implemente/clé manquante)', agentAutoWithPin.status === 400 && (agentAutoWithPin.data.error === 'non_implemente' || agentAutoWithPin.data.error === 'cle_api_manquante'), JSON.stringify(agentAutoWithPin));

    const actionNoPin = await req('POST', '/api/action', { action: 'shutdown' }, token);
    check('action shutdown sans second PIN -> 401 (non executee)', actionNoPin.status === 401 && actionNoPin.data.error === 'shell_pin_requis', JSON.stringify(actionNoPin));
    const actionBogus = await req('POST', '/api/action', { action: 'inexistante' }, token);
    check('action inconnue -> 400 avant second PIN', actionBogus.status === 400 && actionBogus.data.error === 'action_inconnue', JSON.stringify(actionBogus));

    const killForceNoPin = await req('POST', '/api/process/kill', { pid: 12345, force: true }, token);
    check('kill force sans second PIN -> 401', killForceNoPin.status === 401 && killForceNoPin.data.error === 'shell_pin_requis', JSON.stringify(killForceNoPin));
    const killBatchNoPin = await req('POST', '/api/process/kill', { pids: [12345, 12346] }, token);
    check('kill lot sans second PIN -> 401', killBatchNoPin.status === 401 && killBatchNoPin.data.error === 'shell_pin_requis', JSON.stringify(killBatchNoPin));

    const echo = await req('POST', '/api/kilo/command', { command: 'Write-Output bonjour-dashboard', timeoutSec: 30 }, token, SHELL_PIN);
    check('kilo commande echo -> 202 + id', echo.status === 202 && echo.data.ok === true && !!echo.data.id, JSON.stringify(echo));
    let echoJob = null;
    for (let i = 0; i < 40 && echo.data && echo.data.id; i++) {
      const r = await req('GET', '/api/kilo/jobs/' + echo.data.id, undefined, token);
      if (r.status === 200) { echoJob = r.data; if (echoJob.status !== 'running') break; }
      await sleep(500);
    }
    check('kilo job echo -> done + sortie capturée', !!echoJob && echoJob.status === 'done' &&
      String(echoJob.output).includes('bonjour-dashboard'), echoJob && echoJob.status + ' / ' + JSON.stringify(echoJob.output));

    const slow = await req('POST', '/api/kilo/command', { command: 'Start-Sleep -Seconds 60', timeoutSec: 0 }, token, SHELL_PIN);
    check('kilo commande longue -> 202', slow.status === 202 && !!slow.data.id, JSON.stringify(slow));
    const stopped = await req('POST', '/api/kilo/jobs/' + slow.data.id + '/stop', {}, token);
    check('kilo stop tâche -> ok', stopped.status === 200 && stopped.data.ok === true, JSON.stringify(stopped));
    let slowJob = null;
    for (let i = 0; i < 30; i++) {
      const r = await req('GET', '/api/kilo/jobs/' + slow.data.id, undefined, token);
      if (r.status === 200) { slowJob = r.data; if (slowJob.status !== 'running') break; }
      await sleep(500);
    }
    check('kilo tâche arrêtée -> stopped', !!slowJob && slowJob.status === 'stopped', slowJob && slowJob.status);

    const jobsList = await req('GET', '/api/kilo/jobs', undefined, token);
    check('kilo jobs -> tableau avec la tâche echo', jobsList.status === 200 && Array.isArray(jobsList.data) &&
      jobsList.data.some(j => j.id === echo.data.id && typeof j.output === 'string'), JSON.stringify(jobsList.data && jobsList.data.length));

    const apps = await req('GET', '/api/apps', undefined, token);
    check('apps -> tableau non vide', apps.status === 200 && Array.isArray(apps.data) && apps.data.length > 0, JSON.stringify(apps.data));

    const home = await fetch(BASE + '/');
    const homeText = await home.text();
    check('page d\'accueil servie avec écran PIN', home.status === 200 && homeText.includes('pinInput'));

    const appJs = await fetch(BASE + '/app.js');
    check('app.js servi', appJs.status === 200);
    const homeCsp = home.headers.get('content-security-policy') || '';
    check('CSP script-src self sans unsafe-inline/CDN', /script-src 'self'/.test(homeCsp) && !/unsafe-inline/.test(homeCsp) && !/cdn\.jsdelivr\.net/.test(homeCsp), homeCsp.slice(0, 240));
    check('headers de securite (nosniff/frame/referrer)',
      home.headers.get('x-content-type-options') === 'nosniff' &&
      home.headers.get('x-frame-options') === 'DENY' &&
      home.headers.get('referrer-policy') === 'no-referrer',
      JSON.stringify(Object.fromEntries(['x-content-type-options', 'x-frame-options', 'referrer-policy'].map(h => [h, home.headers.get(h)]))));
    const themeRes = await fetch(BASE + '/theme-init.js');
    check('theme-init.js servi (pas de script inline)', themeRes.status === 200);
    const chartRes = await fetch(BASE + '/vendor/chart.umd.min.js');
    check('Chart.js vendored servi', chartRes.status === 200 && (chartRes.headers.get('content-length') || '0') !== '0');

    const second = await req('POST', '/api/login', { pin: PIN });
    const token2 = second.data.token;
    const logoutTicketRes = await req('POST', '/api/ws/ticket', {}, token2);
    const logoutWsCode = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?ticket=' + encodeURIComponent(logoutTicketRes.data.ticket));
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(null); }, 5000);
      ws.on('open', () => {
        ws.on('close', (code) => { clearTimeout(timer); resolve(code); });
        req('POST', '/api/logout', {}, token2).then(() => {
          setTimeout(() => { try { ws.close(); } catch (e) {} resolve(null); }, 2000);
        });
      });
      ws.on('error', () => { /* le close suit */ });
    });
    check('logout ferme le WebSocket du token -> 1008', logoutWsCode === 1008, 'code=' + logoutWsCode);
    await req('POST', '/api/logout', {}, token2);
    const meAfterLogout = await req('GET', '/api/me', undefined, token2);
    check('logout invalide la session -> 401', meAfterLogout.status === 401, JSON.stringify(meAfterLogout));

    // Verrouillage cote serveur : une session verrouillee refuse toutes les routes /api sauf /api/unlock
    const lockRes = await req('POST', '/api/lock', {}, token);
    check('session lock -> 200', lockRes.status === 200 && lockRes.data.locked === true, JSON.stringify(lockRes));
    const lockedMonitoring = await req('GET', '/api/monitoring', undefined, token);
    check('route protegee refusee quand verrouillee -> 423', lockedMonitoring.status === 423 && lockedMonitoring.data.error === 'session_verrouillee', JSON.stringify(lockedMonitoring));
    const lockedApps = await req('GET', '/api/apps', undefined, token);
    check('autre route protegee refusee quand verrouillee -> 423', lockedApps.status === 423, JSON.stringify(lockedApps));
    const unlockRes = await req('POST', '/api/unlock', { pin: PIN }, token);
    check('session unlock -> 200', unlockRes.status === 200 && unlockRes.data.unlocked === true, JSON.stringify(unlockRes));
    const unlockedMonitoring = await req('GET', '/api/monitoring', undefined, token);
    check('route protegee accessible apres deverrouillage -> 200', unlockedMonitoring.status === 200, JSON.stringify(unlockedMonitoring));

    // Verrouillage : toutes les routes sensibles renvoient 423 (avant evenementiel).
    const lock3 = await req('POST', '/api/lock', {}, token);
    check('session lock (3) -> 200', lock3.status === 200 && lock3.data.locked === true, JSON.stringify(lock3));
    const lockedMatrix = [
      ['GET', '/api/config', undefined],
      ['GET', '/api/projects', undefined],
      ['GET', '/api/audit', undefined],
      ['POST', '/api/kilo/command', { command: 'Write-Output x', shellPin: SHELL_PIN }],
      ['POST', '/api/agent/prompt', { prompt: 'x', agent: 'kilo', auto: false }],
      ['POST', '/api/process/kill', { pid: 12345, force: true, shellPin: SHELL_PIN }],
      ['POST', '/api/action', { action: 'shutdown', shellPin: SHELL_PIN }],
      ['POST', '/api/screenshot', {}]
    ];
    for (const [m, p, b] of lockedMatrix) {
      const r = await req(m, p, b, token);
      check('423 ' + m + ' ' + p + ' quand verrouillee', r.status === 423 && r.data && r.data.error === 'session_verrouillee', JSON.stringify(r));
    }
    const unlock3 = await req('POST', '/api/unlock', { pin: PIN }, token);
    check('session unlock (3) -> 200', unlock3.status === 200 && unlock3.data.unlocked === true, JSON.stringify(unlock3));

    // Capture d'ecran : sans token -> 401
    const screenshotNoToken = await req('POST', '/api/screenshot');
    check('screenshot sans token -> 401', screenshotNoToken.status === 401 && screenshotNoToken.data.error === 'non_authentifie', JSON.stringify(screenshotNoToken));

    // Capture d'ecran : enabled=false dans config.json -> 403
    const screenshotDisabled = await req('POST', '/api/screenshot', {}, token);
    check('screenshot desactive -> 403', screenshotDisabled.status === 403 && screenshotDisabled.data.error === 'screenshot_desactive', JSON.stringify(screenshotDisabled));

    // Capture d'ecran : session verrouillee -> 423
    const lock2 = await req('POST', '/api/lock', {}, token);
    check('session lock (2) -> 200', lock2.status === 200 && lock2.data.locked === true, JSON.stringify(lock2));
    const screenshotLocked = await req('POST', '/api/screenshot', {}, token);
    check('screenshot session verrouillee -> 423', screenshotLocked.status === 423 && screenshotLocked.data.error === 'session_verrouillee', JSON.stringify(screenshotLocked));

    // Deverrouiller pour les tests de PIN sur /api/unlock
    const unlock2 = await req('POST', '/api/unlock', { pin: PIN }, token);
    check('session unlock (2) -> 200', unlock2.status === 200 && unlock2.data.unlocked === true, JSON.stringify(unlock2));

    // Capture d'ecran : requireShellPin doit exiger le second PIN.
    // config.json desactive la capture par defaut : on active temporairement
    // enabled=true sur un serveur auxiliaire, puis on restaure le fichier.
    const shotPort = PORT + 7;
    let shotChild = null;
    try {
      const cfg = JSON.parse(originalConfig);
      cfg.screenshot = Object.assign({}, cfg.screenshot, { enabled: true, requireShellPin: true });
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
      shotChild = startAux({ PIN, SHELL_PIN }, shotPort);
      auxChildren.push(shotChild);
      await waitHealthPort(shotPort, shotChild);
      const shotLogin = await reqAux(shotPort, 'POST', '/api/login', { pin: PIN });
      const shotToken = shotLogin.data.token;
      const shotNoPin = await reqAux(shotPort, 'POST', '/api/screenshot', {}, shotToken);
      check('screenshot sans second PIN -> 401', shotNoPin.status === 401 && shotNoPin.data.error === 'shell_pin_requis', JSON.stringify(shotNoPin));
      const shotBadPin = await reqAux(shotPort, 'POST', '/api/screenshot', {}, shotToken, 'mauvais');
      check('screenshot second PIN invalide -> 401', shotBadPin.status === 401 && shotBadPin.data.error === 'shell_pin_invalide', JSON.stringify(shotBadPin));
      const shotOk = await reqAux(shotPort, 'POST', '/api/screenshot', {}, shotToken, SHELL_PIN);
      const shotPng = shotOk.status === 200 && shotOk.data && shotOk.data.ok === true &&
        typeof shotOk.data.image === 'string' && shotOk.data.image.startsWith('data:image/png;base64,') &&
        Buffer.from(shotOk.data.image.split(',')[1], 'base64')[0] === 0x89;
      check('screenshot avec second PIN valide -> 200 + PNG', shotPng, shotOk.status + ' ' + JSON.stringify(shotOk.data && shotOk.data.error));
    } finally {
      try {
        fs.writeFileSync(cfgPath, originalConfig);
      } finally {
        if (shotChild) await killTree(shotChild.pid);
      }
    }

    // 5 mauvais PIN sur /api/unlock -> blocage (429 au 5eme)
    let unlockFailCount = 0;
    let lastUnlockFail = null;
    for (let i = 0; i < 5; i++) {
      const r = await req('POST', '/api/unlock', { pin: '0000' }, token);
      if (r.status === 429) unlockFailCount += 1;
      lastUnlockFail = r;
    }
    check('5 mauvais PIN sur unlock -> blocage 429', unlockFailCount >= 1 && lastUnlockFail.status === 429 && lastUnlockFail.data.error === 'pin_bloque', JSON.stringify(lastUnlockFail));

    // PIN par defaut/faible : le demarrage doit etre refuse (fail-closed).
    const weakChild = startAux({ PIN: '1234', SHELL_PIN: 'x' }, PORT + 2);
    auxChildren.push(weakChild);
    const weakExit = await new Promise(resolve => {
      const t = setTimeout(() => { try { weakChild.kill(); } catch (e) {} resolve(null); }, 5000);
      weakChild.on('exit', code => { clearTimeout(t); resolve(code); });
    });
    check('PIN 1234 -> demarrage refuse (non-zero)', weakExit !== 0, 'code=' + weakExit);

    // SHELL_PIN absent : fail-closed sur shell/auto/destructif, monitoring toujours OK.
    const noShellPort = PORT + 1;
    const noShellChild = startAux({ PIN, SHELL_PIN: '' }, noShellPort);
    auxChildren.push(noShellChild);
    await waitHealthPort(noShellPort, noShellChild);
    const noShellLogin = await reqAux(noShellPort, 'POST', '/api/login', { pin: PIN });
    check('serveur sans SHELL_PIN : login OK', noShellLogin.status === 200 && !!noShellLogin.data.token, JSON.stringify(noShellLogin));
    const noShellToken = noShellLogin.data.token;
    const noShellKilo = await reqAux(noShellPort, 'POST', '/api/kilo/command', { command: 'Write-Output x', shellPin: '' }, noShellToken, '');
    check('serveur sans SHELL_PIN : kilo commande -> 403 non configure', noShellKilo.status === 403 && noShellKilo.data.error === 'shell_pin_non_configure', JSON.stringify(noShellKilo));
    const noShellAgent = await reqAux(noShellPort, 'POST', '/api/agent/prompt', { prompt: 'x', agent: 'kilo', auto: false }, noShellToken, '');
    check('serveur sans SHELL_PIN : agent kilo -> 403 non configure', noShellAgent.status === 403 && noShellAgent.data.error === 'shell_pin_non_configure', JSON.stringify(noShellAgent));
    const noShellMon = await reqAux(noShellPort, 'GET', '/api/monitoring', undefined, noShellToken);
    check('serveur sans SHELL_PIN : monitoring -> 200', noShellMon.status === 200, JSON.stringify(noShellMon));
    await killTree(noShellChild.pid);

    // Second PIN : 5 mauvais essais -> 429 + Retry-After (blocage par IP).
    const blockPort = PORT + 5;
    const blockChild = startAux({ PIN, SHELL_PIN }, blockPort);
    auxChildren.push(blockChild);
    await waitHealthPort(blockPort, blockChild);
    const blockLogin = await reqAux(blockPort, 'POST', '/api/login', { pin: PIN });
    const blockToken = blockLogin.data.token;
    let blockLast = null, blockStatus = 0, blockHeaders = null;
    for (let i = 0; i < 5; i++) {
      const r = await fetch('http://127.0.0.1:' + blockPort + '/api/kilo/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': blockToken, 'X-Shell-Pin': 'mauvais' },
        body: JSON.stringify({ command: 'Write-Output x' })
      });
      blockHeaders = r.headers;
      blockStatus = r.status;
      blockLast = await r.json();
    }
    check('second PIN 5 mauvais -> 429 shell_pin_bloque', blockStatus === 429 && blockLast.error === 'shell_pin_bloque', JSON.stringify(blockLast));
    check('429 second PIN -> Retry-After numerique', blockHeaders && /^\d+$/.test(blockHeaders.get('retry-after') || ''), blockHeaders && blockHeaders.get('retry-after'));

    // PIN manquant : demarrage refuse (fail-closed), sauf DASHBOARD_DEV.
    const noPinChild = startAux({ PIN: '', SHELL_PIN: 'x' }, PORT + 6);
    auxChildren.push(noPinChild);
    const noPinExit = await new Promise(resolve => {
      const t = setTimeout(() => { try { noPinChild.kill(); } catch (e) {} resolve(null); }, 5000);
      noPinChild.on('exit', code => { clearTimeout(t); resolve(code); });
    });
    check('PIN manquant -> demarrage refuse (non-zero)', noPinExit !== 0, 'code=' + noPinExit);
  } catch (e) {
    failures += 1;
    console.error('ERREUR FATALE:', e.message);
  } finally {
    clearTimeout(watchdog);
    try {
      fs.writeFileSync(cfgPath, originalConfig);
    } catch (e) {
      failures += 1;
      console.error('RESTAURATION CONFIG:', e.message);
    }
    for (const c of auxChildren) { try { await killTree(c.pid); } catch (e) { /* deja arrete */ } }
    await killTree(child.pid);
  }

  console.log(failures === 0 ? '\nTOUS LES TESTS PASSENT' : '\n' + failures + ' ÉCHEC(S)');
  process.exit(failures === 0 ? 0 : 1);
}

main();
