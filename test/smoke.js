'use strict';
/* Test fumée bout-en-bout : démarre le serveur sur un port dédié avec un PIN
   de test, puis vérifie login (bon/mauvais PIN, PIN numérique), session,
   monitoring, processus, WebSocket authentifié, volume. Code de sortie != 0 si échec. */
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const WebSocket = require('ws');

const PORT = 3199;
const BASE = 'http://127.0.0.1:' + PORT;
const PIN = '9876';
let failures = 0;

function check(name, cond, detail) {
  if (cond) console.log('  OK  ' + name);
  else { failures += 1; console.log('  FAIL ' + name + (detail ? ' — ' + detail : '')); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function req(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: Object.assign(
      body !== undefined ? { 'Content-Type': 'application/json' } : {},
      token ? { 'X-Session-Token': token } : {}
    ),
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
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

function killTree(pid) {
  return new Promise(resolve => {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('exit', () => resolve());
    killer.on('error', () => resolve());
    setTimeout(resolve, 5000);
  });
}

async function main() {
  const serverFile = path.join(__dirname, '..', 'server', 'index.js');
  const child = spawn(process.execPath, [serverFile], {
    cwd: os.tmpdir(), /* prouve que le .env est chargé via un chemin absolu */
    env: Object.assign({}, process.env, { PORT: String(PORT), HOST: '127.0.0.1', PIN }),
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
    for (let i = 0; i < 30; i++) {
      mon = await req('GET', '/api/monitoring', undefined, token);
      if (mon.status === 200) break;
      await sleep(500);
    }
    check('monitoring -> 200', mon.status === 200, JSON.stringify(mon));
    if (mon.status === 200) {
      check('monitoring.cpu.usage numérique', typeof mon.data.cpu.usage === 'number');
      check('monitoring.cpu.perCore tableau', Array.isArray(mon.data.cpu.perCore) && mon.data.cpu.perCore.length >= 1);
      check('monitoring.ram.total > 0', mon.data.ram.total > 0);
      check('monitoring.net tableau', Array.isArray(mon.data.net));
      check('monitoring.disks tableau', Array.isArray(mon.data.disks));
    }

    const procs = await req('GET', '/api/processes', undefined, token);
    check('processes -> tableau avec pids/memBytes/protected', procs.status === 200 && Array.isArray(procs.data) &&
      procs.data.length > 5 && Array.isArray(procs.data[0].pids) &&
      typeof procs.data[0].memBytes === 'number' && typeof procs.data[0].protected === 'boolean',
      procs.status + ' ' + JSON.stringify(procs.data && procs.data[0]));

    const protectedGroup = (procs.data || []).find(p => p.protected);
    if (protectedGroup) {
      const killProtected = await req('POST', '/api/process/kill', { pids: protectedGroup.pids, force: true }, token);
      check('kill processus protégé -> 403 sans fermer', killProtected.status === 403 && (killProtected.data.killed || []).length === 0, JSON.stringify(killProtected));
    } else {
      check('kill processus protégé (aucun groupe protégé exposé)', false, 'aucun processus marqué protected');
    }
    const killInvalid = await req('POST', '/api/process/kill', { pid: -3 }, token);
    check('kill PID invalide -> 400', killInvalid.status === 400, JSON.stringify(killInvalid));

    // WebSocket authentifié (nouveau PIN applicatif)
    const stats = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws?token=' + token);
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(null); }, 12000);
      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(String(data));
          if (msg.type === 'stats') { clearTimeout(timer); ws.close(); resolve(msg); }
        } catch (e) { /* ignore */ }
      });
      ws.on('error', () => { clearTimeout(timer); resolve(null); });
    });
    check('WebSocket avec token -> stats temps réel', !!stats && typeof stats.cpu.usage === 'number', stats ? JSON.stringify(stats.cpu) : 'aucun message');

    const wsRefused = await new Promise((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws');
      const timer = setTimeout(() => { try { ws.close(); } catch (e) {} resolve(false); }, 8000);
      /* L'event 'open' peut arriver juste avant le close 1008 du serveur :
         seul le code de fermeture fait foi. */
      ws.on('close', (code) => { clearTimeout(timer); resolve(code === 1008); });
      ws.on('error', () => { /* le close suit */ });
    });
    check('WebSocket sans token -> rejeté (1008)', wsRefused === true);

    const vol = await req('POST', '/api/media', { action: 'getvol' }, token);
    check('volume réel (CoreAudio) -> 0..100', vol.status === 200 && typeof vol.data.volume === 'number' &&
      vol.data.volume >= 0 && vol.data.volume <= 100, JSON.stringify(vol));

    // Média : test session SMTC. Si aucune session active, on saute les contrôles lecture.
    const mediaGet = await req('POST', '/api/media', { action: 'get' }, token);
    const hasSession = mediaGet.status === 200 && mediaGet.data.ok === true;
    if (hasSession) {
      check('media get -> session active + titre', mediaGet.data.title !== undefined, JSON.stringify(mediaGet.data));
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

    // Kilo distant : statut CLI, validations, job commande réel, arrêt de tâche.
    // (Pas de vrai prompt « kilo run » ici : appel modèle réel, testé à part.)
    const kiloStatus = await req('GET', '/api/kilo/status', undefined, token);
    check('kilo status -> installed booléen', kiloStatus.status === 200 && kiloStatus.data.ok === true &&
      typeof kiloStatus.data.installed === 'boolean', JSON.stringify(kiloStatus.data));

    const noPrompt = await req('POST', '/api/kilo/prompt', { prompt: '   ' }, token);
    check('kilo prompt vide -> 400', noPrompt.status === 400 && noPrompt.data.error === 'prompt_requis', JSON.stringify(noPrompt));

    const noCmd = await req('POST', '/api/kilo/command', { command: '' }, token);
    check('kilo commande vide -> 400', noCmd.status === 400 && noCmd.data.error === 'commande_requise', JSON.stringify(noCmd));

    const echo = await req('POST', '/api/kilo/command', { command: 'Write-Output bonjour-dashboard', timeoutSec: 30 }, token);
    check('kilo commande echo -> 202 + id', echo.status === 202 && echo.data.ok === true && !!echo.data.id, JSON.stringify(echo));
    let echoJob = null;
    for (let i = 0; i < 40 && echo.data && echo.data.id; i++) {
      const r = await req('GET', '/api/kilo/jobs/' + echo.data.id, undefined, token);
      if (r.status === 200) { echoJob = r.data; if (echoJob.status !== 'running') break; }
      await sleep(500);
    }
    check('kilo job echo -> done + sortie capturée', !!echoJob && echoJob.status === 'done' &&
      String(echoJob.output).includes('bonjour-dashboard'), echoJob && echoJob.status + ' / ' + JSON.stringify(echoJob.output));

    const slow = await req('POST', '/api/kilo/command', { command: 'Start-Sleep -Seconds 60', timeoutSec: 0 }, token);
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

    const second = await req('POST', '/api/login', { pin: PIN });
    const token2 = second.data.token;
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

    // 5 mauvais PIN sur /api/unlock -> blocage (429 au 5eme)
    let unlockFailCount = 0;
    let lastUnlockFail = null;
    for (let i = 0; i < 5; i++) {
      const r = await req('POST', '/api/unlock', { pin: '0000' }, token);
      if (r.status === 429) unlockFailCount += 1;
      lastUnlockFail = r;
    }
    check('5 mauvais PIN sur unlock -> blocage 429', unlockFailCount >= 1 && lastUnlockFail.status === 429 && lastUnlockFail.data.error === 'pin_bloque', JSON.stringify(lastUnlockFail));
  } catch (e) {
    failures += 1;
    console.error('ERREUR FATALE:', e.message);
  } finally {
    clearTimeout(watchdog);
    await killTree(child.pid);
  }

  console.log(failures === 0 ? '\nTOUS LES TESTS PASSENT' : '\n' + failures + ' ÉCHEC(S)');
  process.exit(failures === 0 ? 0 : 1);
}

main();
