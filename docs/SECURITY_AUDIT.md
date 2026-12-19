# Security Audit — PC Dashboard 2.0.0

- **Date:** 2026-12-19
- **Scope:** `pc-dashboard` v2.0.0 (Node/Express, WebSocket, PWA, PowerShell COM/.NET helpers, Kilo/agent integration)
- **Artifacts reviewed:** `server/index.js`, `server/media.ps1`, `server/volume.ps1`, `server/metrics-worker.ps1`, `server/screenshot.ps1`, `public/app.js`, `public/index.html`, `public/style.css`, `public/sw.js`, `public/theme-init.js`, `public/logo.png`, `vendor/chart.umd.min.js`, `setup.ps1`, `start.ps1`, `config.json`, `.env.example`, `package.json`, `test/smoke.js`, `test/check-powershell.ps1`
- **Method:** manual code review, STRIDE threat model, automated smoke tests, runtime functional tests, PowerShell parsing/behavior tests, dependency audit
- **Status:** High-risk issues fixed and verified. Residual accepted risks are listed in section 8. No commits were made; all work is in the working tree.

> **Secret handling:** `.env` is gitignored and is not committed. No PIN, SHELL_PIN, or API key is reproduced in this report. During verification, `.env` was rotated; the new values were written only to `.env`.

---

## 1. Executive summary

The pre-audit build had critical authentication and authorization gaps: weak/default credentials were accepted, privileged shell/agent/action endpoints did not consistently require the second PIN, a missing `SHELL_PIN` failed open, WebSocket sessions could be reused, and screenshots/audit data lacked adequate abuse controls. These have been remediated with fail-closed behavior, rate limiting, single-use WebSocket tickets, second-PIN gating for privileged operations, audit redaction, CSP/security headers, and deployment hardening.

Post-remediation, the application is reasonable for **LAN or VPN use with a strong PIN and restricted network exposure**. It must **not** be directly exposed to the Internet without a reverse proxy/TLS, firewall rules, and a deliberate risk acceptance. The dashboard uses a single shared PIN; it is not a multi-user identity system.

Verification results at the time of writing:

| Check | Result |
|---|---|
| `npm test` (smoke, incl. new regression cases) | **PASS** — all tests pass |
| `npm run check` (JS syntax) | **PASS** |
| `npm run check:deps` (`npm audit --omit=dev --audit-level=high`) | **PASS** — 0 vulnerabilities |
| `npm run check:ps` (PowerShell parse/config) | **PASS** — after fixing `media.ps1` |
| Functional API suite (metrics, screenshot, media, audit, `.env` credentials) | **PASS** |
| `start.ps1` background mode | **PASS** — health, login, monitoring; stopped and PID cleaned |

Two functional defects were found and fixed during verification (section 6): an invalid PowerShell `switch` clause in `media.ps1` and an invalid `New-Object` call in `screenshot.ps1`.

---

## 2. Trust boundaries and assets

```text
Browser/PWA (phone/PC)
   |  HTTPS (if configured) or plain HTTP on LAN
   |  JSON API + WebSocket (single-use ticket)
Express server (auth, sessions, rate limits, CSP, audit)
   |  PowerShell scripts / .NET performance counters / Windows APIs
Media SMTC, CoreAudio, screen capture, process control, metrics
   |
Kilo CLI / agent providers (optional, shell-capable)

Secrets: .env (PIN, SHELL_PIN, provider API keys)
Config:   config.json (projects, apps, protected processes, screenshot toggles)
Logs:     logs/audit.log (secrets redacted on write and read; rotated 1 MB / 5 files)
```

Trust boundaries:

1. **Internet vs LAN/VPN** — the server is not designed as a public Internet service.
2. **Browser origin vs API** — cookies/tokens are not used for API auth; the client sends `X-Session-Token`. Same-origin checks apply to state-changing browser requests when `Origin` is present.
3. **Unauthenticated vs authenticated** — login/unlock are rate-limited; all other `/api` routes require a valid session; locked sessions return `423`.
4. **Base PIN vs second PIN** — the base PIN grants dashboard access; the second PIN is required for shell commands, agent kilo/auto execution, forced/batched process kills, and destructive system actions.
5. **Local OS trust** — any local administrator or the service account can read `.env`, logs, and process memory. The dashboard assumes a trusted OS session.

Assets: screen captures, media thumbnails/titles, process lists, metrics, audit history, shell/agent execution, API keys in `.env`.

---

## 3. Threat model (STRIDE)

| Actor | Capability | Relevant threats | Primary controls |
|---|---|---|---|
| Remote LAN attacker, no PIN | Network access | Brute force, login CSRF/SSRF-ish host tricks, resource exhaustion | Fail-closed PIN, per-scope rate limits, global failure block, Host/Origin checks, body size limit, WS caps |
| Remote LAN attacker, base PIN | Dashboard session | Escalate to shell/destructive actions, screenshot abuse, audit spam | Second PIN for privileged routes/actions, protected processes, mutex/5s screenshot limit, audit redaction/cap |
| Malicious/browser XSS | Same-origin script execution | Token theft, action execution, data exfiltration | CSP without `unsafe-inline`, no CDN/inline scripts, vendored assets, `nosniff`, frame/referrer policies, safe image handling |
| Malicious job output/content | Data returned to UI | Secret leakage in job output/audit | Audit redaction on read; job output remains sensitive — do not run commands that emit secrets into shared logs; base PIN is trusted |
| Local user with base PIN | Dashboard session | Kill/stop jobs, view outputs, screenshot if enabled | Second PIN for force/batch kill and privileged actions; job stop is availability-only (section 8) |
| Local administrator/service account | OS access | Read `.env`/logs, inject processes, bypass app controls | OS ACLs (`-HardenAcl` optional), file permissions, physical/OS security; app cannot constrain local admin |
| Malicious network peer | Spoof Host/Origin, WebSocket handshake | Host header abuse, CSRF, ticket theft | Host allowlist, same-origin checks for state-changing requests, ticket bound to session/IP/15 s, single use |

---

## 4. Findings and remediation

| ID | Severity (pre → post) | Finding | Remediation | Verification |
|---|---|---|---|---|
| F-01 | Critical → Fixed | Weak/default/missing PIN; unauthenticated or default-authenticated access | Startup fail-closed (`PIN` required, 8 digits or long passphrase; `1234`/`admin`/`password`/short numeric rejected unless `DASHBOARD_DEV=1`, which generates an 8-digit PIN); timing-safe PIN comparison; 8 h sessions; lock/unlock flow | `server/index.js:36-70,302-352,434+`; smoke: PIN `1234` startup refusal, missing PIN refusal, login matrix, lock/unlock |
| F-02 | Critical → Fixed | Privileged endpoints/actions not consistently gated; missing `SHELL_PIN` failed open | `shellPinGate` (401 missing/invalid, 403 when unset, 429 blocked); `requireShellPin` middleware; `/api/kilo/command`, `/api/kilo/prompt`, `/api/agent/prompt` (kilo/auto), force/batched kill, lock/sleep/shutdown/restart require the second PIN; `abort` remains base-PIN cancellation | `server/index.js:316-352,1051-1066,1097-1126,1279,1364-1376`; smoke second-PIN matrix; `.env` E2E (no/wrong pin → 401, correct → 202, shutdown blocked, invalid PID → 400) |
| F-03 | High → Fixed | No brute-force protection; unlimited attempts | Per-scope attempts for login/unlock/shellpin (5 / 15 min, then 30 s block, `Retry-After`), global failure block, attempt pruning; reset on success | `server/index.js:221-270,316-348`; smoke: 5 bad unlock attempts → 429 |
| F-04 | High → Fixed | Long-lived session token in WebSocket URL; ticket reuse; sockets not closed on lock/PIN change | Single-use WS tickets (15 s TTL, bound to session/IP), handshake-only auth, origin checks, close on lock/PIN change/session invalidation, connection/payload limits, max clients | `server/index.js:272+,586-599,1476-1520`; smoke: reuse → 1008, no ticket → 1008, lock close → 1008 |
| F-05 | High → Fixed | Shell/agent/action/kill operations lacked second PIN (or allowed destructive batch/force without it) | Central gate; force/batch kill requires shell PIN; invalid PIDs → 400 before execution; protected processes and PID ≤ 4 rejected; actions require PIN except `abort` | `server/index.js:942-978,1051-1066,1279,1364-1376`; smoke kill/action/agent matrix; `.env` E2E |
| F-06 | High → Fixed | Screenshot endpoint lacked auth/config/mutex/rate/PIN and could be abused | `requireAuth`; disabled by default; `requireShellPin: true` when enabled; in-flight mutex; 1 capture/5 s with `429` + `Retry-After`; `no-store`; redacted logging; PNG via `screenshot.ps1` | `server/index.js:1089-1126`; API test with enabled config: 200 PNG data URI, second call 429; smoke: no token 401, disabled 403, locked 423, and 401 without/invalid shell PIN → 200 PNG with valid PIN (temporary enabled config); direct script PNG test |
| F-07 | Medium → Fixed | Inline theme bootstrap, CDN Chart.js, missing CSP/headers, no body/static cache policy | `/theme-init.js`, vendored `vendor/chart.umd.min.js`, strict CSP, security headers, 16 kb JSON limit, static cache rules, HSTS only on secure/FORCE_HTTPS | `server/index.js:393-417`; `public/index.html`, `public/theme-init.js`, `public/sw.js`; smoke CSP/headers/theme/vendor checks |
| F-08 | Medium → Fixed | Audit log could expose secrets and allowed unbounded reads | Secret redaction patterns on read; `limit` capped 1–500; redacted target/meta; audit rotation 1 MiB/5 files | `server/index.js:161-190,1316-1336`; audit redaction test with fake secret (absent from API, marker present) |
| F-09 | Medium → Fixed | Hot reload could accept empty/weak PIN and fail open; PIN change did not invalidate sessions | `fs.watchFile` reload; empty/weak PIN fail-closed; valid PIN invalidates sessions/WS/tickets; no default fallback | `server/index.js:1515-1540`; code-reviewed (not separately automated; see residual) |
| F-10 | High → Fixed | Protected processes / invalid PID / force semantics | Protected set from config plus defaults, PID ≤ 4 rejected, force/batch requires second PIN, `taskkill` failures reported | `server/index.js:86-91,942-978`; smoke protected kill 403, invalid PID 400, force/batch second-PIN tests |
| F-11 | Critical → Fixed | Kilo/agent endpoints could execute local shell/agent work with only the base PIN | `/api/kilo/command` always `requireShellPin`; `/api/kilo/prompt` and `/api/agent/prompt` kilo/auto require it via shared job logic; prompt length limits | `server/index.js:1279,1364-1376`; smoke second-PIN tests for kilo command/prompt, agent kilo/auto |
| F-12 | High → Fixed | System actions (lock/sleep/shutdown/restart) without second PIN | `SYSTEM_ACTIONS` gate except `abort`; `abort` only cancels a pending shutdown | `server/index.js:1044-1066`; smoke shutdown action second-PIN test |
| F-13 | Medium → Fixed | `setup.ps1` could retain weak/default secrets; no clear rotation/ACL story | CSPRNG 8-digit PIN / 24-char alnum SHELL_PIN; rotate weak/short values; warnings; optional `-HardenAcl` with service-account caveat; `-SkipInstall` | `setup.ps1:15-108`; `.env` metadata verification (8-digit PIN, 24-char SHELL_PIN); values not printed in this report |
| F-14 | Low → Fixed | `start.ps1` lacked PID/log rotation/health/failure handling | PID file, 5 MB log rotation, health check, error tail/non-zero exit, foreground cleanup | `start.ps1:25-84`; background test on port 3101 (health/login/monitoring), stopped |
| F-15 | Medium → Fixed (functional) | `media.ps1` used an invalid multi-condition `switch` clause (`'volup','voldown'`), causing a parse error | Split into separate `volup`/`voldown` cases | `server/media.ps1:119-131`; `check:ps` passes; smoke volup/voldown pass |
| F-16 | Medium → Fixed (functional) | `screenshot.ps1` used invalid `New-Object` positional syntax, so capture failed | Use `-ArgumentList @(...)` | `server/screenshot.ps1:5`; direct PNG test (101,488 bytes, valid signature); API screenshot 200 |
| F-17 | Medium → Fixed (deployment) | Actual `.env` contained weak/default 4-digit PIN and SHELL_PIN values and `HOST=0.0.0.0` | Rotated via `setup.ps1 -SkipInstall`; 8-digit PIN and 24-char SHELL_PIN now present; `.env` gitignored; restart required to apply to a running process | `.env` metadata verification (length/charset only); `.env` E2E login/shell-pin test; live `:3001` restart note (section 9) |

---

## 5. Key remediation details

### 5.1 Fail-closed authentication and PIN policy

- Missing/weak PIN blocks startup unless `DASHBOARD_DEV=1`; dev mode generates a random 8-digit PIN and warns.
- PIN comparison uses SHA-256 + `crypto.timingSafeEqual`.
- Sessions expire after 8 h; locking a session returns `423` for protected routes; unlock requires the base PIN and a valid session.
- Changing the PIN via hot reload invalidates all sessions and WebSocket tickets.

References: `server/index.js:36-70`, `:302-352`, `:434-470`, `:1515-1540`.

### 5.2 Second PIN and privileged operations

`shellPinGate` enforces: configured `SHELL_PIN` (otherwise 403 fail-closed), per-scope attempt limit, missing/incorrect PIN (401), success resets attempts. It is used as middleware for `/api/kilo/command` and inline for kilo/auto agent prompts, force/batched kills, and destructive actions. `/api/action` `abort` is the only base-PIN action. Invalid process IDs are filtered/rejected before any kill logic, and protected processes/PIDs ≤ 4 return 403.

References: `server/index.js:316-352`, `:942-978`, `:1051-1066`, `:1279`, `:1364-1376`.

### 5.3 WebSocket ticket flow

The client obtains a single-use ticket via `POST /api/ws/ticket` (authenticated) and opens `ws://.../ws?ticket=...`. The ticket is consumed on first use, expires in 15 s, is bound to the session (the client IP is recorded), and the socket is closed when the session locks, logs out, or the session expires/PIN changes. The session token itself is not placed in the URL. Connection/payload limits and a maximum client count reduce resource exhaustion.

References: `server/index.js:272+`, `:586-599`, `:1476-1520`; `public/app.js` ticket/WS logic.

### 5.4 Screenshot and audit controls

Screenshot: disabled by default; second PIN required when enabled (`requireShellPin: true`); single in-flight capture; 5-second minimum interval; `429` with `Retry-After`; `Cache-Control: no-store`; base64 PNG returned in memory only. Audit: entries are redacted on write (`target`/`meta`) and again on read (`bearer`, `password`/`token`/`api_key`/`secret`, `sk-`, `ghp_`, `AIza...` patterns), `limit` is capped at 500, and files are rotated (1 MB / 5). Redaction covers recognized key/value and token formats; unrecognized secret formats may still persist, so avoid real secrets in commands and restrict `logs/` ACLs.

References: `server/index.js:161-190`, `:1089-1126`, `:1316-1336`.

### 5.5 Frontend and PWA

The lock screen stores the session token separately (`lockedToken`), handles `423` by showing the lock screen, and clears tokens on logout/lock. Shell-PIN actions use a modal and never persist the second PIN. WebSocket connections use tickets and re-authenticate after lock/unlock. Media thumbnails/screenshots pass through a safe-image helper (data URIs only for remote media). The service worker precaches app/theme/vendor/logo assets and excludes API/WS/token/no-store responses.

References: `public/app.js:15,82,122,146,176-231,297,380,944,1074,1473,1499,1545,1669,1708-1732,1806-1808`; `public/sw.js`; `public/index.html`.

### 5.6 Deployment scripts

`setup.ps1` generates/rotates CSPRNG secrets, validates weak values, runs `npm ci`/audit unless `-SkipInstall`, and optionally hardens ACLs on `.env`/`logs` for the current account/SYSTEM/Administrators. It warns that `-HardenAcl` must use the correct service account. `start.ps1` manages a PID file, rotates logs at 5 MB, checks health, and exits non-zero with a log tail on failure.

References: `setup.ps1:15-108`, `start.ps1:25-84`.

### 5.7 Session lifecycle: logout, expiry, and socket closure

- `/api/logout` deletes the session and closes that session's WebSocket with `1008 session_terminee`, so a logout cannot leave a live socket receiving broadcasts.
- The 20 s WebSocket heartbeat also closes sockets whose session expired (8 h TTL) or is locked with `1008 session_expiree`, closing the window where a dormant socket outlives invalidation.
- Regression coverage in `test/smoke.js`: logout invalidates the session and closes its socket; lock closes the socket `1008`; reused ticket, missing ticket, and foreign `Origin` are rejected `1008`; 5 wrong second-PIN attempts → `429 shell_pin_bloque` + numeric `Retry-After`; unknown/absolute project IDs → `400 projet_invalide` before any execution; missing/weak PIN startup exits non-zero (fail-closed).

References: `server/index.js:532-548` (logout + per-token socket close), `:1502-1516` (heartbeat expiry/lock close), `:1471-1500` (ticket/origin/auth).

---

## 6. Verification defects found and fixed

These were found while exercising the fixes, not by the original threat model:

1. **`server/media.ps1` invalid `switch` clause**
   - Before: `'volup', 'voldown' { ... }` — PowerShell parser error: *“Bloc d’instruction manquant dans la clause de l’instruction switch”* at line 119.
   - After: separate `volup` and `voldown` cases with explicit `+5`/`-5` clamping.
   - Verification: `npm run check:ps` passes; smoke `media volup`/`media voldown` pass against real SMTC/CoreAudio.

2. **`server/screenshot.ps1` invalid `New-Object` syntax**
   - Before: `New-Object System.Drawing.Bitmap $bounds.Width $bounds.Height (...)` — error: *“Impossible de trouver un paramètre positionnel acceptant l’argument « 864 »”*.
   - After: `New-Object System.Drawing.Bitmap -ArgumentList @($bounds.Width, $bounds.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)`.
   - Verification: direct capture produces a valid PNG (101,488 bytes, PNG signature); `/api/screenshot` returns a PNG data URI and a second immediate request gets `429`.

3. **Test-shape correction (not a product defect):** `/api/monitoring` nests CPU/RAM (`cpu.usage`, `cpu.perCore`, `ram.available`) and returns `net` as an array. The temporary functional assertion was corrected to that shape; smoke now also requires non-empty `net` and `ram.available > 0`.

---

## 7. Verification matrix and evidence

Commands used:

```powershell
npm test
npm run check
npm run check:deps
npm run check:ps
```

| Scenario | Result | Evidence |
|---|---|---|
| Smoke suite (auth, lock, WS tickets/origin/reuse, media, kilo, traversal, process kill, weak/missing PIN, shell-PIN lockout + `Retry-After`, CSP/headers, logout/expiry) | **PASS** | `TOUS LES TESTS PASSENT`; includes `monitoring.ram.available > 0`, `monitoring.net non vide`, `screenshot.ps1 -> PNG valide (>10 Ko)`, `WebSocket Origin evil -> rejeté (1008)`, `kilo projet inconnu/traversal -> 400`, `second PIN 5 mauvais -> 429` + `Retry-After`, `PIN manquant -> demarrage refuse` |
| JS syntax check | **PASS** | `node --check` on server/frontend/tests |
| Dependency audit (production, high+) | **PASS** | `found 0 vulnerabilities` |
| PowerShell parse/config check | **PASS** | `OK checks PowerShell/secrets/config/package.json` |
| Functional API suite (port 3100, test credentials, screenshot enabled temporarily) | **PASS** | login, `/api/monitoring` cpu/net/ram, history, screenshot 200 PNG + 429, media getvol/get, `/api/me`, `/api/audit`; config reverted to `enabled:false` |
| `start.ps1` background mode (port 3101, test credentials) | **PASS** | health, login with inherited env, monitoring; stopped, PID file removed |
| `.env` rotation end-to-end (port 3102, actual `.env` PIN/SHELL_PIN, values not printed) | **PASS** | login with `.env` PIN; kilo command without/wrong shell PIN → 401; correct shell PIN → 202; shutdown without/wrong PIN → 401 and no action; invalid PID → 400; monitoring OK |
| Audit redaction (fake secret in a command, read back via `/api/audit`) | **PASS** | fake secret absent from API response, `[redacted]` marker present, limit ≤ 500 |
| Direct PowerShell: SMTC get/volup/voldown/mute | **PASS** | real session metadata; volume 22→27 (volup), 27→22 (voldown), mute toggled and restored |
| Direct `screenshot.ps1` | **PASS** | valid PNG signature, 101,488 bytes |
| Live metrics worker / `.NET` counters | **PASS** | `/api/monitoring` returns finite CPU, per-core array, non-empty network interfaces, available RAM; history points |
| Screenshot second-factor gate (temporary `enabled:true`, `requireShellPin:true`) | **PASS** | `401 shell_pin_requis` without PIN, `401 shell_pin_invalide` with wrong PIN, `200` PNG data URI with valid `SHELL_PIN`; config restored afterwards |
| Live `:3001` instance | **Stopped after verification** | PID 15580 (started before the `.env` rotation) was terminated; no process holds pre-rotation credentials. Test servers 3100/3101/3102 and `:3001` are stopped; `logs/server.pid` cleaned; no leftover node/metrics-worker processes |

Notes:

- The functional API and `.env` tests used environment overrides where appropriate; the `.env` E2E read the rotated values without printing them.
- `screenshot.enabled` was temporarily set to `true` for the API test and for the smoke test (with `requireShellPin:true`) and reverted to `false` (secure default).
- Test servers on ports 3100/3101/3102 were stopped, and the live `:3001` instance (PID 15580) was terminated after verification; `logs/server.pid` was cleaned and no leftover node/metrics-worker processes remain. The Kilo CLI was left running (it has its own metrics worker, which is normal).
- `logs/audit.log` was verified after the redaction test: 0 occurrences of `FAKE_SECRET_9X7_QZ` and 1 `[redacted]` marker; entries are redacted on write and on read. Real audit entries from the live instance remain.

---

## 8. Residual risks and accepted decisions

1. **Network exposure / single-factor PIN.** The dashboard is a single shared PIN. Rate limits reduce brute force but there is no MFA, per-user account, or lockout persistence across restarts. Keep it on LAN/VPN, bind to `127.0.0.1` when remote access is unnecessary, or use a VPN/reverse proxy with TLS and firewall rules. Do not port-forward directly to the Internet.
2. **Live process and rotation.** No process is running with pre-rotation credentials (the former `:3001` PID 15580 was terminated). After any `.env` rotation, restart the service so the new PIN/SHELL_PIN are loaded; a running process keeps old credentials in memory and hot reload only applies on file change.
3. **`.env`/log ACLs and redaction coverage.** `.env` is gitignored, but file permissions depend on the OS/service account. Run `setup.ps1 -HardenAcl` only with the correct service account (it grants the current account/SYSTEM/Administrators). The journal redacts recognized secret patterns on write and read, but unrecognized formats may persist; avoid real secrets in commands and restrict `logs/` ACLs.
4. **Shared identity / job visibility.** There are no per-user accounts. Any base-PIN holder can list jobs, view outputs, and stop jobs (availability/visibility). Job stopping does not start new commands; privileged command execution still requires the second PIN. Per-user auth/authorization is future work.
5. **Browser E2E not automated.** PIN modal, lock/unlock UI, WS ticket re-entry, PWA offline behavior, and screenshot rendering in a real browser were not exercised by an automated browser test. Use the manual checklist in section 10.
6. **Real LLM prompts not automated.** Smoke tests cover kilo command/job/stop and auth, not live model calls. Prompt injection/tool approval behavior depends on the CLI/provider; auto-approve mode increases risk and requires the second PIN.
7. **Hot reload not separately automated.** The fail-closed reload/invalidation logic is code-reviewed; an automated test that rewrites `.env` during a run was not added (it would mutate deployment secrets). Verify after a PIN change manually.
8. **WebSocket/CSP/proxy nuances.** CSP allows `ws:`/`wss:` schemes for the app's real-time connection; the app is same-origin. `TRUST_PROXY`/`ALLOWED_HOSTS` must be configured correctly behind a reverse proxy, otherwise rate-limit keys and Host checks may be wrong. `TRUST_PROXY=true` is rejected.
9. **Screenshot optional and sensitive.** The repo ships with `screenshot.enabled:false` and `requireShellPin:true`; if enabled, every capture still requires the second PIN. Captures are in memory/HTTP responses (`no-store`), not on disk by the server, but browser/proxy caches or logs may retain them depending on deployment.
10. **Point-in-time dependency audit.** `0` high/critical production vulnerabilities at check time; rerun `npm run check:deps` periodically and after dependency updates.
11. **Local/OS trust.** Local administrators, the service account, and anyone with OS access can read `.env`, logs, and memory, or inject code. The app cannot mitigate local admin compromise; use OS hardening, ACLs, and physical security.
12. **Metrics/GPU/temperature best-effort.** Missing GPU/temp data is shown as empty/null rather than fabricated; this is a functionality limitation, not a security control.

---

## 9. Deployment and operations runbook

1. **Prepare/rotate secrets**
   ```powershell
   .\setup.ps1           # rotates weak/short PIN/SHELL_PIN, installs deps, audits criticals
   .\setup.ps1 -SkipInstall   # rotation only (deps already installed)
   ```
   `setup.ps1` prints the new PIN once so the operator can store it. `SHELL_PIN` is regenerated when missing/short. Do not commit `.env`; keep it out of tickets/chat. Use `-HardenAcl` only when running as the correct service account.

2. **Start**
   ```powershell
   .\start.ps1           # background, PID file, logs, health check
   .\start.ps1 -Foreground
   ```
   Logs: `logs/server-out.log`, `logs/server-err.log` (5 MB rotation). PID: `logs/server.pid`.

3. **Network**
   - Prefer `HOST=127.0.0.1` for local-only; use LAN/VPN when remote access is required.
   - Do not expose directly to the Internet. If behind a reverse proxy, configure TLS, `TRUST_PROXY` (integer 0–5 or `loopback`; `true` is rejected), and `ALLOWED_HOSTS` as needed.
   - Firewall the port to trusted networks only; no port forwarding.

4. **Apply rotation to a running instance**
   - Restart the dashboard after rotating `.env`; the running process keeps old credentials in memory.
   - Verify login, a shell-pinned action (e.g. Kilo command), and that unprivileged actions still work.

5. **Verify**
   ```powershell
   npm test
   npm run check
   npm run check:deps
   npm run check:ps
   ```
   Manual checklist: section 10.

6. **Incident/response**
   - Rotate `PIN`/`SHELL_PIN` and provider keys if exposure is suspected; restart.
   - Review `logs/audit.log` (entries are redacted on write and read; check for unexpected secret formats before rotating).
   - Check rate-limit blocks/`Retry-After`, WS close codes (`1008` auth/lock/expiry, `1013` busy), and process kill results.
   - Restore from a trusted backup; rebuild/reinstall if compromise is suspected.

---

## 10. Manual browser/operational checklist

1. Start with `.\setup.ps1` (rotate) and `.\start.ps1`; open the displayed URL; confirm the PIN screen (no inline script; theme applied).
2. Submit a wrong PIN 5 times → `429` with `Retry-After` (`pin_bloque` for login/unlock, `shell_pin_bloque` for shell actions); wait/retry; confirm the correct PIN works after the window.
3. Lock from the UI → lock screen; protected API calls return `423`; an open WebSocket closes with `1008`. Unlock with the PIN → app resumes; locked token is cleared appropriately.
4. Second-PIN flows: forced/batched process kill, Kilo command, Kilo/agent prompt (kilo/auto), shutdown/restart/sleep/lock → modal; wrong PIN → 401/429; `abort` with the base PIN only cancels a pending shutdown.
5. WebSocket: DevTools shows `POST /api/ws/ticket` then `ws://.../ws?ticket=...`; reusing the ticket closes `1008`; locking closes the socket `1008`; no session token in the URL.
6. Screenshot (if enabled): returns a PNG; a second immediate request returns `429`; with `requireShellPin:true`, the shell PIN is requested; no disk artifact from the server.
7. PWA/offline: install to the home screen; reload offline; confirm precached app/theme/Chart.js; confirm API/WS are not cached and screenshots are `no-store`.
8. Security headers/CSP in DevTools: no inline script, no CDN requests, `nosniff`, `X-Frame-Options: DENY`, referrer policy, CSP as configured.
9. Functional paths: monitoring/CPU/RAM/network/disks, process list/protected kill behavior, media SMTC (play/pause/next/prev/volume/mute), Kilo status/job/stop, audit list/redaction, config/projects.
10. After any PIN/SHELL_PIN change: restart (or rely on hot reload and verify invalidation), confirm old tokens are rejected (`401`), and re-test privileged actions.

---

## 11. Files changed by this update

- `server/index.js` — auth/PIN, rate limiting, sessions/lock, WS tickets, shell gate, screenshot, audit redaction, headers/CSP/body limit, hot reload, process kill protections.
- `server/media.ps1` — fixed invalid `switch` cases; volume/mute/get/playback handling.
- `server/screenshot.ps1` — fixed `New-Object` argument syntax; PNG capture.
- `server/metrics-worker.ps1`, `server/volume.ps1` — UTF-8/output/error handling and metric recovery (reviewed/tested via API).
- `public/app.js`, `public/index.html`, `public/style.css`, `public/sw.js`, `public/theme-init.js`, `public/logo.png` — lock/token handling, second-PIN modal, WS tickets, safe images, CSP-friendly asset loading, PWA cache updates, logo integration and glass surfaces.
- `setup.ps1`, `start.ps1` — secret rotation/CSPRNG, optional ACL hardening, install/audit, PID/log/health management.
- `config.json`, `.env.example`, `package.json`/`package-lock.json` — secure defaults, project path, screenshot option, scripts/deps, committed lockfile for reproducible installs.
- `docs/SECURITY_AUDIT.md`, `README.md`, `docs/shots/IMG_*.PNG` — audit relocated under `docs/`, README rewrite with real screenshots, consolidated screenshots.
- `scripts/capture-readme-shots.ps1` — optional README screenshot generation via the local API.
- `test/smoke.js`, `test/check-powershell.ps1` — expanded regression coverage (second PIN, lock matrix, WS tickets, weak/missing PIN, CSP/headers, metrics data, screenshot PNG, PowerShell checks).

See the Git history for commits. Never commit `.env` or logs containing secrets.
