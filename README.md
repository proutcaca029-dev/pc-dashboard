<p align="center">
  <img src="public/logo.png" alt="PC Dashboard" width="160">
</p>

<h1 align="center">PC Dashboard</h1>

<p align="center">
  Tableau de bord Windows pour mobile : monitoring temps réel, contrôle de session, média, processus, agents IA et capture d'écran — en réseau local.
</p>

<p align="center">
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square">
  <img alt="Windows" src="https://img.shields.io/badge/Windows-10%2B-0078D4?style=flat-square">
  <img alt="PWA installable" src="https://img.shields.io/badge/PWA-installable-5A0FC8?style=flat-square">
  <img alt="Réseau local ou VPN" src="https://img.shields.io/badge/network-LAN%2FVPN-2ecc71?style=flat-square">
</p>

> **Réseau local uniquement.** N'exposez jamais ce serveur directement sur Internet. Le tableau de bord utilise un PIN partagé ; les actions shell/destructives exigent un second PIN.

## Aperçu

![Capture d'écran du tableau de bord](docs/shots/IMG_4848.PNG)

Les captures ci-dessous sont des images réelles prises depuis un téléphone, versionnées dans `docs/shots/` (828×1792). Elles ne sont pas des maquettes.

## Fonctionnalités

- **Monitoring temps réel** : CPU, RAM, GPU, réseau, disques, interfaces et graphiques.
- **Processus** : liste, recherche, tri, arrêt avec protection des processus critiques.
- **Média** : SMTC/CoreAudio — lecture, suivre/précédent, volume et muet.
- **Actions** : verrouillage, veille, arrêt, redémarrage et lancement d'applications.
- **Agents IA** : Kilo/Cline/Claude via des jobs PowerShell ; le second PIN protège l'exécution.
- **Capture d'écran** optionnelle, désactivée par défaut et protégée par le second PIN.
- **Journal d'audit** avec masquage des secrets, PWA installable et mode hors-ligne partiel.
- **WebSocket temps réel** avec ticket à usage unique.

## Démarrage rapide (Windows)

1. Installez **Node.js 20+** : https://nodejs.org
2. Depuis la racine du dépôt, lancez l'installeur :
   ```powershell
   .\setup.ps1
   ```
   Il génère/rotationne `PIN` et `SHELL_PIN` dans `.env`, installe les dépendances et lance un audit de criticité. Le PIN affiché ne doit pas être commité ni partagé.
3. Démarrez :
   ```powershell
   .\start.ps1
   ```
   ou `npm start` / `.\start.ps1 -Foreground`.
4. Ouvrez l'URL affichée sur le PC, scannez le QR code depuis votre téléphone et saisissez le PIN.
5. Ajoutez l'application à l'écran d'accueil (Safari, Chrome ou Edge) pour l'utiliser en PWA.

`.env` est ignoré par Git : ne le committez pas. Après modification des secrets, redémarrez le serveur, ou laissez le rechargement à chaud s'appliquer et vérifiez l'invalidation des sessions.

## Accès depuis un autre réseau (VPN)

**Règle d'or : pas d'exposition directe sur Internet et pas de redirection de port (port forwarding) sur la box/routeur.** Le dashboard écoute sur `127.0.0.1` par défaut, utilise un PIN partagé (pas de MFA, pas de comptes utilisateurs) et ne doit être joignable que depuis un réseau de confiance.

Le moyen le plus simple pour y accéder depuis un autre réseau :

1. Sur le PC hôte, démarrez le dashboard :
   ```powershell
   .\start.ps1
   ```
2. Installez **Tailscale** (ou WireGuard / ZeroTier) sur le PC hôte et sur l'appareil distant, avec le même compte.
3. Depuis l'appareil distant, ouvrez `http://<IP-Tailscale-du-PC-hôte>:3000`. Aucun port n'est ouvert sur Internet.
4. Connectez-vous avec le `PIN` généré par `.\setup.ps1`. Le `SHELL_PIN` protège la capture d'écran, l'arrêt/veille/redémarrage, les processus et les commandes shell.

Option avancée : reverse proxy TLS derrière VPN/LAN avec `HOST=127.0.0.1`, `TRUST_PROXY` borné (`0`–`5` ou `loopback` ; `true` refusé), `ALLOWED_HOSTS` restreint et pare-feu sur le port.

## Architecture

```
[Téléphone / PWA] --HTTPS + WebSocket (ticket)--> [Node/Express sur le PC]
                                                      |
        +------------------+------------------+--------+----------+
        |                  |                  |        |
 /api/monitoring      /api/media         /api/screenshot   /api/kilo/*
        |                  |                  |        |
 [metrics-worker]   [media.ps1 /        [screenshot.ps1] [jobs PowerShell]
  .NET counters      volume.ps1]        (PNG en mémoire)
        |
 [Windows : SMTC, CoreAudio, GDI+, compteurs .NET]
```

Le serveur écoute par défaut sur `127.0.0.1` ; passez à `0.0.0.0` seulement si un accès réseau est réellement nécessaire, puis filtrez par pare-feu. Le WebSocket utilise un ticket à usage unique ; le second PIN protège les actions shell/destructives et la capture d'écran.

## Configuration

**`.env`** (racine, non commité) :
- `PIN` : code d'accès fort (8 chiffres ou phrase longue ; les valeurs faibles sont refusées au démarrage, sauf `DASHBOARD_DEV=1` en test local).
- `SHELL_PIN` : second PIN pour shell/Kilo/agent auto/kill forcé/en lot/actions systèmes. S'il est absent ou vide, ces fonctions privilégiées sont désactivées (fail-closed).
- `PORT` (défaut `3000`), `HOST` (`127.0.0.1` en local ; `0.0.0.0` seulement si nécessaire), `TRUST_PROXY` (`0`–`5` ou `loopback` ; `true` refusé), `ALLOWED_HOSTS` (hôtes supplémentaires, séparés par des virgules).
- `DASHBOARD_DEV=1` : test local uniquement.
- Clés d'agents IA optionnelles : `CLAUDE_API_KEY`, `CLINE_API_KEY`, `CUSTOM_AGENT_URL`, `CUSTOM_AGENT_KEY`.

Le PIN/SHELL_PIN est rechargé à chaud depuis `.env` ; une valeur vide ou faible ferme le serveur (fail-closed) et invalide les sessions/tickets WebSocket en cours. Le changement de `PORT` demande un redémarrage.

**`config.json`** :
- `screenshot.enabled` : `false` par défaut dans ce dépôt ; `screenshot.requireShellPin` doit rester `true` quand la capture est activée.
- `inactivityLockMinutes`, `apps`, `protectedProcesses`, `projects`, `ui` et `alerts` : comportement et intégrations.

## Sécurité

- PIN/SHELL_PIN forts obligatoires ; rotation CSPRNG via `setup.ps1` ; démarrage fail-closed sur PIN vide ou faible.
- Second PIN requis pour shell/Kilo/agent auto/kill forcé/en lot/actions système ; `SHELL_PIN` absent = fonctions privilégiées désactivées.
- Limitation de tir (login/déverrouillage/PIN shell), tickets WebSocket à usage unique, fermeture des sockets sur verrouillage ou changement de PIN.
- CSP stricte (pas de script inline ni de CDN), en-têtes de sécurité, assets Chart.js/theme vendored, corps limité à 16 Ko, en-têtes de cache.
- Journal d'audit avec masquage des secrets à l'écriture et à la lecture, limite de lecture (500), rotation 1 Mo/5 fichiers ; capture désactivée par défaut et protégée par le second PIN quand elle est activée.
- Voir [`docs/SECURITY_AUDIT.md`](docs/SECURITY_AUDIT.md) pour le modèle de menaces, les corrections, la matrice de vérification et les risques résiduels.

**Ne jamais exposer le serveur directement sur Internet.** Réseau local ou VPN uniquement, sans redirection de port. Le tableau de bord utilise un PIN partagé (pas de comptes utilisateurs) : toute personne connaissant le PIN a un accès en lecture au tableau de bord, et le second PIN est requis pour les actions shell/destructives. Après rotation de `.env`, redémarrez le service. Durcissez les ACL de `.env`/`logs/` (`setup.ps1 -HardenAcl`, avec le bon compte de service) ; le journal masque les secrets reconnus, mais évitez les secrets vrais dans les commandes et restreignez les ACL de `logs/`. Risques résiduels : [`docs/SECURITY_AUDIT.md`](docs/SECURITY_AUDIT.md).

## Captures réelles

<p align="center">
  <img src="docs/shots/IMG_4848.PNG" alt="Capture 1 du tableau de bord" width="240">
  <img src="docs/shots/IMG_4849.PNG" alt="Capture 2 du tableau de bord" width="240">
  <img src="docs/shots/IMG_4850.PNG" alt="Capture 3 du tableau de bord" width="240">
</p>
<p align="center">
  <img src="docs/shots/IMG_4851.PNG" alt="Capture 4 du tableau de bord" width="240">
  <img src="docs/shots/IMG_4852.PNG" alt="Capture 5 du tableau de bord" width="240">
  <img src="docs/shots/IMG_4853.PNG" alt="Capture 6 du tableau de bord" width="240">
</p>
<p align="center">
  <img src="docs/shots/IMG_4854.PNG" alt="Capture 7 du tableau de bord" width="240">
  <img src="docs/shots/IMG_4855.PNG" alt="Capture 8 du tableau de bord" width="240">
  <img src="docs/shots/IMG_4856.PNG" alt="Capture 9 du tableau de bord" width="240">
</p>

Le script `.\scripts\capture-readme-shots.ps1` peut générer deux captures supplémentaires (`monitoring.png` et `agents-shell.png`) depuis l'API locale, avec saisie masquée du PIN et du second PIN. Il active temporairement `screenshot.enabled`, restaure `config.json` et arrête l'instance de test. La seconde capture nécessite un commutateur manuel vers l'onglet Agents IA/shell. Une capture `pin-login.png` peut être ajoutée manuellement si vous souhaitez documenter l'écran de connexion.

## Scripts utiles

- `.\start.ps1` / `npm run start:background` : lancement arrière-plan (PID, logs, rotation 5 Mo, health check).
- `npm start` : lancement au premier plan.
- `.\setup.ps1` / `npm run setup` : rotation des secrets, installation et audit critique.
- `npm run check` : syntaxe JS.
- `npm run check:ps` : syntaxe/config PowerShell et `.env.example`.
- `npm run check:deps` : audit des dépendances de production (high/critical).
- `npm test` : tests bout-en-bout (smoke).
- `npm run check:all` : tous les contrôles précédents + tests.
- `.\scripts\capture-readme-shots.ps1` : génère des captures README (PIN/SHELL_PIN et commutateur manuel requis pour la seconde).

### Accès depuis un autre réseau (VPN)

Ne jamais exposer le serveur directement sur Internet et ne pas configurer de redirection de port (port forwarding) sur la box ou le routeur.

1. Démarrer `pc-dashboard` sur le PC hôte (`.\start.ps1`).
2. Installer **Tailscale** (ou WireGuard / ZeroTier) sur le PC hôte et sur l'appareil distant avec le même compte.
3. Ouvrir `http://<IP-Tailscale-du-PC-hôte>:3000` depuis l'appareil distant (sans ouvrir de port sur Internet).
4. Se connecter avec le `PIN` ; `SHELL_PIN` reste requis pour la capture d'écran, l'arrêt de processus, l'extinction/redémarrage et les commandes shell.

**Option avancée** : reverse proxy avec TLS derrière un VPN ou un LAN, en gardant `HOST=127.0.0.1`, un `TRUST_PROXY` borné et `ALLOWED_HOSTS` restreint.  

## Arborescence

```
.
├── docs/
│   ├── SECURITY_AUDIT.md
│   └── shots/
│       ├── IMG_4848.PNG … IMG_4856.PNG
├── public/
│   ├── app.js
│   ├── index.html
│   ├── style.css
│   ├── sw.js
│   ├── theme-init.js
│   ├── logo.png
│   ├── manifest.json
│   ├── icon-192.png
│   ├── icon-512.png
│   └── vendor/chart.umd.min.js
├── scripts/capture-readme-shots.ps1
├── server/
│   ├── index.js
│   ├── media.ps1
│   ├── metrics-worker.ps1
│   ├── screenshot.ps1
│   └── volume.ps1
├── test/
│   ├── smoke.js
│   └── check-powershell.ps1
├── setup.ps1
├── start.ps1
├── config.json
├── package.json
├── package-lock.json
├── .env.example
└── .gitignore
```

`.env` et `logs/` sont ignorés par Git, tout comme `node_modules/`.

## Historique

- **v2.0.0** : audit de sécurité, verrouillage par inactivité, capture d'écran, journal d'audit et durcissement des scripts PowerShell.
- Les tags de release et le détail des versions sont dans l'historique Git.
