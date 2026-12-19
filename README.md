# PC Dashboard

<p align="center">
  <img src="public/logo.png" alt="PC Dashboard" width="160">
</p>

Tableau de bord de controle PC Windows accessible depuis votre telephone sur le reseau local (PWA, plein ecran). Monitoring temps reel (CPU, RAM, GPU, reseau, disques, processus), controle de session (veille, verrouillage, arret/redemarrage), media (volume CoreAudio), capture d'ecran, journal d'audit et acces a Kilo.

## Aperçu

![Monitoring — PC Dashboard](docs/shots/monitoring.png)

![Agents IA et shell — PC Dashboard](docs/shots/agents-shell.png)

Ces captures sont générées par `.\scripts\capture-readme-shots.ps1` : le script active temporairement `screenshot.enabled`, capture via l'API locale (`/api/login` puis `/api/screenshot` avec le second PIN), puis restaure la configuration et arrête l'instance de test. Si les fichiers sont absents, lancez le script ; il crée `docs/shots/`.

Capture manuelle facultative : `docs/shots/pin-login.png` (écran de connexion) n'est pas fournie pour l'instant ; placez-y une capture si vous souhaitez l'ajouter.

## Architecture

```
[Telephone / PWA] --HTTPS + WebSocket (ticket)--> [Node/Express sur le PC]
                                                      |
      +------------------+------------------+----------+----------+
      |                 |                  |                 |
/api/monitoring    /api/media         /api/screenshot    /api/kilo/*
      |                 |                  |                 |
[metrics-worker]  [media.ps1 /      [screenshot.ps1]   [jobs PowerShell]
 .NET counters    volume.ps1]        (PNG en memoire)
      |
[Windows : SMTC, CoreAudio, GDI+, compteurs .NET]
```

Le serveur ecoute par defaut sur `127.0.0.1` (LAN/VPN si necessaire). Le frontend est une PWA ; le WebSocket utilise un ticket a usage unique, et le second PIN protege les actions shell/destructives ainsi que la capture d'ecran.

## Captures d'écran

Captures reelles du tableau de bord, versionnees dans `public/assets/` :

![PC Dashboard](public/assets/IMG_4848.PNG)
![PC Dashboard](public/assets/IMG_4849.PNG)
![PC Dashboard](public/assets/IMG_4850.PNG)
![PC Dashboard](public/assets/IMG_4851.PNG)
![PC Dashboard](public/assets/IMG_4852.PNG)
![PC Dashboard](public/assets/IMG_4853.PNG)
![PC Dashboard](public/assets/IMG_4854.PNG)
![PC Dashboard](public/assets/IMG_4855.PNG)
![PC Dashboard](public/assets/IMG_4856.PNG)

## Installation rapide (Windows)

1. Installez **Node.js LTS** (>= 20) : https://nodejs.org
2. Double-cliquez sur **`setup.ps1`** (si Windows bloque : clic droit -> « Executer avec PowerShell »). Il génère/rotationne un PIN fort et un `SHELL_PIN` fort, installe les dépendances et lance un audit de criticité. Le PIN affiché ne doit pas être commité ni partagé.
3. Lancez **`.\start.ps1`** (arrière-plan, avec PID/logs/health check) ou `npm start` / `.\start.ps1 -Foreground`.
4. Ouvrez l'URL affichée (ou flashez le QR code) sur votre téléphone et saisissez le PIN.
5. Ajoutez à l'écran d'accueil : Safari -> Partager -> « Sur l'écran d'accueil ».

## Configuration

**`.env`** (à la racine, non commité) :
- `PIN=` : code d'accès (8 chiffres ou phrase longue ; `1234`, `admin`, `password`, les nombres < 8 caractères et les valeurs vides sont refusés au démarrage, sauf `DASHBOARD_DEV=1` en test local qui génère un PIN)
- `SHELL_PIN=` : second PIN pour les commandes shell, Kilo/agent en auto, kills forcés/en lot et actions destructives (verrou, veille, arrêt, redémarrage). S'il est vide/absent, ces fonctions privilegiées sont désactivées (fail-closed), pas ouvertes.
- `PORT=` : port du serveur (défaut `3000`)
- `HOST=` : `127.0.0.1` en local, `0.0.0.0` seulement si un accès réseau est réellement nécessaire (filtrer par firewall/pare-feu, ne pas exposer sur Internet)
- `TRUST_PROXY=` : `0`–`5` ou `loopback` si un proxy inverse fait confiance au client ; `true` est refusé
- `ALLOWED_HOSTS=` : hôtes supplémentaires autorisés (liste séparée par des virgules)
- `DASHBOARD_DEV=1` : test local uniquement (avertit et génère un PIN si absent)
- `CLAUDE_API_KEY=`, `CLINE_API_KEY=`, `CUSTOM_AGENT_URL=`, `CUSTOM_AGENT_KEY=` : clés d'agents IA (optionnel)

Le PIN/`SHELL_PIN` est rechargé à chaud depuis `.env` ; une valeur vide/faible ferme le serveur (fail-closed) et un PIN valide invalide les sessions/tickets WebSocket en cours. Le changement de `PORT` demande un redémarrage. Après une rotation de `.env`, redémarrez l'instance en cours d'exécution : elle conserve les anciens secrets en mémoire.

**`config.json`** :
- `inactivityLockMinutes` : minutes d'inactivité avant verrouillage automatique
- `screenshot.enabled` : active/désactive la capture d'écran (défaut `false` dans ce dépôt) ; `screenshot.requireShellPin` : doit être `true` — quand la capture est activée, le second PIN est obligatoire
- `apps` : applications lançables depuis le dashboard
- `protectedProcesses` : processus interdits à l'arrêt

## Journal de sécurité (audit 2026-12-19)

- PIN/`SHELL_PIN` forts obligatoires ; rotation CSPRNG via `setup.ps1` ; démarrage fail-closed sur PIN vide/faible.
- Second PIN requis pour shell/Kilo/agent auto/kill forcé/en lot/actions système ; `SHELL_PIN` absent = fonctions privilégiées désactivées.
- Limitation de tir (login/déverrouillage/PIN shell), tickets WebSocket à usage unique (15 s), fermeture des sockets sur verrouillage/changement de PIN.
- CSP stricte (pas de script inline/CDN), en-têtes de sécurité, assets Chart.js/theme vendored, limite de corps 16 Ko, en-têtes de cache.
- Journal d'audit avec masquage des secrets à l'écriture et à la lecture et limite de lecture (500), rotation 1 Mo/5 fichiers ; capture d'écran désactivée par défaut, `requireShellPin: true` quand elle est activée, mutex/intervalle 5 s.
- Voir `SECURITY_AUDIT.md` pour le modèle de menaces, le détail des corrections, la matrice de vérification et les risques résiduels.

## Logs de MAJ

**v2.0.1** :
- README simplifié et installeur allégé
- Release GitHub v2.0.1 publiée

**v2.0.0** :
- Journal d'audit (`logs/audit.log`, rotation 1 Mo / 5 fichiers, accès protégé)
- Capture d'écran (`POST /api/screenshot`, base64 en mémoire, jamais sur disque, 1 capture/5 s)
- Verrouillage par inactivité + écran de verrouillage PIN
- Blocage après 5 PIN erronés (30 s)
- Token de session vérifié sur toutes les routes et le WebSocket

## Sécurité

N'exposez jamais ce serveur directement sur Internet — réseau local ou VPN uniquement, sans redirection de port sur votre box. Le tableau de bord utilise un PIN partagé (pas de comptes utilisateurs) : considérez que toute personne connaissant le PIN a un accès à la ponctualité du tableau de bord, et que le second PIN est requis pour les actions shell/destructives. Après une rotation de `.env`, redémarrez le service pour appliquer les nouveaux secrets. Durciissez les ACL de `.env`/`logs/` (`setup.ps1 -HardenAcl`, avec le bon compte de service) ; le journal d'audit masque les secrets reconnus à l'écriture et à la lecture, mais évitez tout de même de placer des secrets vrais dans des commandes et restreignez les ACL de `logs/`. Risques résiduels et vérification détaillée : `SECURITY_AUDIT.md`.

## Scripts utiles

- `.\start.ps1` / `npm run start:background` : lancer en arrière-plan (PID, logs, rotation 5 Mo, health check)
- `npm start` : lancer le serveur au premier plan
- `npm run setup` / `.\setup.ps1` : créer/rotationner les secrets et installer les dépendances
- `npm run check` : vérifier la syntaxe des fichiers JS
- `npm run check:ps` : vérifier la syntaxe/config PowerShell et `.env.example`
- `npm run check:deps` : audit des dépendances de production (high/critical)
- `npm test` : tests bout-en-bout
