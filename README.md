# PC Dashboard — v2

**Un tableau de bord de contrôle de PC Windows accessible depuis un iPhone ou n'importe quel appareil sur votre réseau local** : monitoring temps réel (CPU, RAM, GPU, réseau, disques, processus), contrôle de la session (veille, verrouillage, arrêt/redémarrage), média (lecture/pause, volume) et accès à des agents IA distants (Kilo, Claude, Cline) depuis votre téléphone. Pensé pour être ajouté à l'écran d'accueil (PWA, plein écran).

**Installation : 1. double-clic sur `setup.ps1` → 2. `npm start` → 3. scanner le QR code avec le PIN → 4. ajouter à l'écran d'accueil.** Voir plus bas.

Dashboard de monitoring et de contrôle de PC Windows, accessible depuis un iPhone (ou tout appareil) via le réseau local en Safari. Conçu pour être ajouté à l'écran d'accueil (PWA, plein écran).

> ## Installation rapide (sans ligne de commande)
>
> 1. Installez **Node.js LTS** : https://nodejs.org (bouton « Windows Installer »). Redémarrez si besoin.
> 2. Téléchargez/extrayez le code dans un dossier, par exemple `C:\pc-dashboard`.
> 3. Dans ce dossier, **double-cliquez sur `setup.ps1`** (Windows peut demander l'autorisation : clic droit → « Exécuter avec PowerShell »).
> 4. Le script installe les dépendances, crée `.env` avec un **PIN aléatoire** et vous l'affiche.
> 5. Lancez le serveur avec `npm start`, ouvrez l'URL (ou le QR code) sur votre téléphone et saisissez le PIN.
>
> C'est tout. Vous serez connecté et le monitoring démarre. Pour changer le PIN ou le port, modifiez `.env` (enregistrez) : le serveur prend le nouveau PIN sans redémarrage (sauf port, qui nécessite un redémarrage).

**Si vous préférez la ligne de commande** (voir plus bas), ou si `setup.ps1` ne se lance pas (politique Windows), utilisez :
```bash
npm install
# copie .env.example -> .env et changez PIN=
npm start
```

## Nouveautés v2

- **PIN modifiable à chaud** : changez `PIN=` dans `.env`, le nouveau PIN est pris en compte **sans redémarrer le serveur** (les sessions ouvertes sont invalidées, il suffit de se reconnecter). Plus jamais d'écran vide après un changement de PIN : si la session stockée dans le navigateur n'est plus valide, l'app revient automatiquement à l'écran de connexion avec un message clair.
- **Métriques temps réel rapides** : un worker PowerShell persistant lit les compteurs de performance Windows (~10 ms/mesure, contre ~6 secondes avant) et diffuse CPU par cœur, RAM, réseau (débit/s) à toutes les pages connectées via un seul flux WebSocket.
- **GPU réel** : charge, température, VRAM utilisée/totale (via `systeminformation`, rafraîchi en arrière-plan).
- **Processus réels** : CPU % et RAM par groupe de processus, fermeture de **toutes** les instances du groupe, protection des processus système (liste de `config.json` + liste par défaut).
- **Volume système réel** : lecture et réglage exact du volume et de l'état muet via l'API CoreAudio de Windows (`server/volume.ps1`), retour d'état au dashboard.
- **Erreurs visibles** : plus aucun échec silencieux — toasts, messages de l'écran de connexion (tentatives restantes, blocage temporaire), pastille d'état de connexion temps réel.
- **Interface refondue** : cartes avec jauges, graphiques d'historique (60 mesures), modales de confirmation, cibles tactiles ≥ 48 px, zone de sécurité iPhone, respect de `prefers-reduced-motion`.
- **PWA** : `manifest.json` + service worker (la page et les scripts sont revalidés en réseau d'abord, donc une correction est visible immédiatement).
- **Capture d'écran** : `POST /api/screenshot` capture l'écran du PC (base64, jamais écrit sur disque), désactivée par défaut (`config.screenshot.enabled`), limitée à 1 capture / 5 s, protégée par authentification et token de session valide.
- **Journal d'audit** : `logs/audit.log` (1 ligne JSON par événement, rotation 1 Mo / 5 fichiers) — login ok/échec, logout, `process_kill`, `action_shutdown/restart/sleep/lock`, `app_launch`. Aucun mot de passe, clé API ni contenu de prompt n'est journalisé. Accès protégé (`GET /api/audit`).
- **Verrouillage par inactivité** : après `inactivityLockMinutes` d'inactivité, l'écran de verrouillage s'affiche (PIN pour déverrouiller). Verrouillage manuel aussi disponible. Après 5 PIN incorrects, blocage 30 s. Les WebSocket rejetent les tokens de session verrouillés.

## Stack

- Backend : Node.js 20+, Express, `ws` (WebSocket)
- Infos système : `systeminformation` (infos statiques, GPU, processus), compteurs de performance .NET via worker PowerShell persistant (CPU/RAM/réseau temps réel), CoreAudio via `server/volume.ps1` (volume)
- Capture d'écran : `server/screenshot.ps1` (System.Drawing + CopyFromScreen, base64 en mémoire)
- QR code : `qrcode-terminal`
- Config : `dotenv`, `config.json`
- Frontend : HTML/CSS/JS vanille, Chart.js (CDN, axe catégorie — aucun adaptateur de dates requis), thème sombre, mobile-first

## Installation

### La plus simple (Windows, recommandée)

1. Installez **Node.js LTS** (https://nodejs.org).
2. Placez le code dans un dossier (ex. `C:\pc-dashboard`).
3. Double-cliquez sur **`setup.ps1`** (si Windows bloque, clic droit → « Exécuter avec PowerShell »).
4. Le script : installe les dépendances (`npm install`), crée `.env` depuis `.env.example` avec un **PIN aléatoire** et l'affiche.
5. Lancez `npm start` (ou double-cliquez sur `start.ps1`).

Le serveur affiche les URL locales + un **QR code**. Flashez-le avec l'iPhone, saisissez le PIN.

### La ligne de commande (si `setup.ps1` ne se lance pas)

```bash
npm install
# Copie .env.example vers .env, puis changez PIN= (par défaut 1234)
# ou : renommez .env.example en .env et mettez un PIN
npm start
```

Le serveur lie `0.0.0.0` : joignable sur le LAN. Ne l'exposez pas sur Internet.

## Configuration

1. Définir le PIN dans `.env` (à la racine du projet, chargé quel que soit le dossier de lancement du serveur) :

```ini
PORT=3000
HOST=0.0.0.0
PIN=1234
SESSION_SECRET=<longue chaîne aléatoire>
```

**Changer le PIN** : modifiez la ligne `PIN=` dans `.env` et enregistrez. Le serveur détecte le changement et l'applique aussitôt (les connexions ouvertes sont fermées : reconnectez-vous avec le nouveau PIN). Aucune autre action n'est requise pour le PIN. Le **port** (`PORT=`) et le chemin des projets (`projects`) nécessitent un redémarrage pour être pris en compte.

**IMPORTANT** : changez le PIN par défaut (`1234`) avant d'utiliser le dashboard sur votre réseau. Le serveur vous avertit au démarrage si le PIN par défaut est toujours actif.

2. Adapter `config.json` si besoin :
   - `apps` : liste des applications lançables depuis le dashboard
   - `protectedProcesses` : processus impossibles à fermer depuis le dashboard (ajoutés à la liste par défaut)
   - `projects` : projets pilotes depuis le dashboard (chemin + commandes start/test/check). Sélecteur dans l'onglet Agents IA.
   - `theme` : couleurs (accent, danger, green, orange, bg, card, border, muted, fg) appliquées automatiquement
   - `ui` : onglets (`enabled`, `label`) et cartes visibles (`cards`), nom de marque
   - `inactivityLockMinutes` : minutes d'inactivité avant verrouillage automatique de l'écran
   - `screenshot.enabled` : active/désactive la capture d'écran (`false` par défaut)

3. Agents IA : le sélecteur fonctionne avec **Kilo** local. Pour **Claude** / **Cline** / **Personnalisé**, définissez les clés dans `.env` :
   - Claude : `CLAUDE_API_KEY=...`
   - Cline : `CLINE_API_KEY=...`
   - Personnalisé : `CUSTOM_AGENT_URL=...` et `CUSTOM_AGENT_KEY=...`
   (L'intégration complète de ces flux API n'est pas encore implémentée ; ils renverront une erreur claire sans clé / non implémenté.)

## Lancement

```bash
npm start
```

ou, sans ligne de commande : double-cliquez sur **`start.ps1`** (démarre en arrière-plan, logs dans `logs/`).

Au démarrage, le terminal affiche les URL locales (IP détectée automatiquement), un QR code à flasher avec l'iPhone, et l'état du PIN (depuis `.env` ou la valeur par défaut).

## Se connecter depuis l'iPhone

1. S'assurer que le PC et l'iPhone sont sur le **même réseau Wi-Fi**.
2. Ouvrir Safari et se rendre sur l'URL affichée (ou flasher le QR code).
3. Saisir le PIN défini dans `.env` (clavier numérique sur mobile).
4. **Ajouter à l'écran d'accueil** : Safari → bouton Partager → "Sur l'écran d'accueil" → confirmer.
5. L'app s'ouvre ensuite en plein écran (sans barre d'adresse Safari) grâce aux balises PWA/Apple.

**Sécurité** : n'exposez PAS ce serveur en dehors de votre réseau local. Ne faites aucune redirection de port sur votre box/routeur. Le serveur lie `0.0.0.0` pour être joignable en local uniquement. Après 5 PIN incorrects, la connexion est bloquée 30 secondes.

## Trouver l'IP du PC

- Invite de commandes / PowerShell : `ipconfig` (adapter IPv4, ex. `192.168.1.x`)
- Ou l'adresse affichée au lancement du serveur dans le terminal.

## Pare-feu Windows

Si la connexion depuis l'iPhone échoue, autoriser Node.js sur les réseaux privés :
- Panneau de configuration → Pare-feu Windows Defender → Paramètres avancés → Règles de trafic entrant → Nouvelle règle → Programme → `node.exe` → autoriser sur les réseaux privés (et publics si nécessaire, déconseillé en dehors du LAN).

## Dépannage

| Symptome | Cause probable / remède |
| --- | --- |
| Le bouton « Se connecter » ne fait rien | L'ancien `app.js` contenait une erreur de syntaxe (corrigé en v2). Videz le cache Safari ou ajoutez la page aux favoris puis rouvrez-la ; le serveur sert les fichiers en `no-cache` et le service worker revalide en réseau d'abord. |
| Écran de monitoring vide après un changement de PIN | Ancien bug : token de session mort affiché sans validation. En v2, l'app valide la session au chargement (`/api/me`) et revient à l'écran PIN avec un message. |
| Nouveaux PIN refusé | Vérifiez la ligne `PIN=` dans `.env` (sans espaces ni guillemets superflus) et enregistrez le fichier : le rechargement est automatique. Aucun redémarrage n'est nécessaire. |
| « Serveur inaccessible » | Serveur arrêté (`npm start` sur le PC), iPhone sur un autre Wi-Fi, ou pare-feu Windows (voir ci-dessus). |
| « Le port 3000 est deja utilise » (`EADDRINUSE`) | Une autre instance du dashboard tourne déjà (autre terminal, ou lancement en arrière-plan). Ouvrez http://127.0.0.1:3000 si le dashboard répond, sinon arrêtez l'autre instance puis relancez. Pour un autre port, changez `PORT` dans `.env` puis redémarrez. |
| Graphiques vides mais valeurs OK | Chart.js n'a pas pu être chargé (CDN injoignable depuis le mobile) : un bandeau l'indique, les valeurs restent live. |
| Température CPU « n/d » | Aucun capteur thermique lisible sur ce PC (fréquent) : affichage honnête plutôt qu'une valeur inventée. |
| Capture d'écran indisponible | `config.screenshot.enabled` est à `false` (défaut) : mettez-le à `true` dans `config.json` et relancez le serveur. Limité à 1 capture / 5 s. |
| Écran verrouillé après inactivité | Saisissez le PIN sur l'écran de verrouillage pour déverrouiller. Délai configurable via `inactivityLockMinutes` dans `config.json`. |

## Démarrage automatique avec Windows (optionnel)

Créer une tâche planifiée :
1. Ouvrir "Planificateur de tâches" → Créer une tâche de base.
2. Déclencheur : au démarrage de l'ordinateur (ou à la connexion de l'utilisateur).
3. Action : démarrer un programme → `powershell.exe` avec `-NoProfile -Command "Start-Process powershell -ArgumentList '-NoProfile -ExecutionPolicy Bypass -File C:\pc-dashboard\start.ps1'"` ou directement `node.exe` avec `C:\pc-dashboard\server\index.js`.
4. Cocher "Exécuter utilisateur connecté" et optionnellement "Masqué".

Exemple `start.ps1` :
```powershell
Start-Process powershell -ArgumentList "-NoProfile -ExecutionPolicy Bypass -Command `"`"cd 'C:\pc-dashboard'; npm start`"`"" -WindowStyle Hidden
```

## Fonctionnalités

- **Monitoring temps réel** (WebSocket, ~1 mesure/seconde, diffusion à toutes les pages connectées) : CPU global/par cœur (nom, nombre de cœurs, fréquence max), RAM utilisée/disponible, GPU (charge, VRAM utilisée/totale, température selon matériel), réseau en réception/envoi par interface, disques avec espace libre et utilisation, graphiques d'historique sur 60 mesures.
- **Processus** : liste groupée par nom triée par CPU/RAM avec recherche instantanée, CPU % et RAM réels, boutons Fermer / Forcer (toutes les instances du groupe), confirmation, liste de protection des processus système critiques, rafraîchissement automatique tant que l'onglet est ouvert.
- **Média** : play/pause, suivant, précédent (touches média Windows injectées via `SendInput`), **volume système lu et réglé exactement** (CoreAudio), état muet réel.
- **Kilo distant** (onglet « Kilo ») : envoyer un prompt à Kilo Code (`kilo run`, session continuée ou nouvelle, auto-approbation des permissions optionnelle) et lancer des commandes shell PowerShell (prédéfinies — `npm start`, `npm test`, `npm run check`, `git status`, `Redémarrer Dashboard`, `Arrêter le Dashboard` — ou libres avec confirmation), dans `F:\pc-dashboard`. `Redémarrer Dashboard` arrête l'instance courante (tous les processus `node.exe`) puis relance `npm start` ; `Arrêter le Dashboard` arrête le serveur (tous les processus `node.exe`). Les tâches tournent en arrière-plan : sortie capturée en direct, délai maximal réglable, bouton d'arrêt.
- **Actions rapides** : verrouiller, veille, éteindre, redémarrer (confirmation + délai d'annulation de 30 s), annuler l'arrêt, lancer une application configurée.
- **Capture d'écran** : capture de l'écran du PC au format base64 (jamais écrit sur disque), limitée à 1 capture / 5 s, désactivée par défaut, protégée par authentification.
- **Journal d'audit** : `logs/audit.log` — login ok/échec, logout, `process_kill`, actions (éteindre/redémarrer/veille/verrouiller), lancement d'apps. Rotation 1 Mo / 5 fichiers. Aucun secret journalisé. Accès protégé.
- **Sécurité** : authentification PIN (comparaison à temps constant, PIN accepté en chaîne ou en nombre), blocage après 5 échecs, rechargement du PIN à chaud avec invalidation des sessions, token de session vérifié sur toutes les routes et le WebSocket, en-têtes de sécurité (CSP, `nosniff`, anti-framing), échappement HTML systématique côté client, verrouillage par inactivité. **Attention** : l'onglet Kilo donne un accès shell complet au PC à toute personne connaissant le PIN — réseau local uniquement, PIN fort, ne jamais exposer le dashboard sur Internet.

## Structure du projet

```
setup.ps1             installation automatique (vérifie Node.js, npm install, crée .env avec PIN aléatoire)
start.ps1             lance le serveur (arrière-plan avec logs, ou -foreground en premier plan)

server/
  index.js            serveur HTTP + WebSocket + toutes les routes API (monitoring, processus, média, kilo/agents, actions, audit, capture d'écran, verrouillage)
  metrics-worker.ps1  worker PowerShell persistant : compteurs de performance CPU/RAM/réseau (~1 mesure/s)
  volume.ps1          lecture/réglage du volume système (CoreAudio)
  media.ps1           touches média (play/pause/skip) via SendInput
  screenshot.ps1      capture d'écran (System.Drawing, base64 en mémoire, jamais sur disque)

public/
  index.html          interface (écran PIN + application, 5 onglets, écran de verrouillage)
  style.css           thème sombre, responsive, mobile-first, PWA
  app.js              logique front : WebSocket temps réel, graphiques, processus, média, agents IA, actions, verrouillage/inactivité
  sw.js               service worker (PWA)
  manifest.json       manifest PWA
  icon-192.png / icon-512.png   icônes PWA

test/
  smoke.js            tests bout-en-bout (npm test) : login, monitoring, processus, WebSocket, volume, kilo, apps, verrouillage, capture d'écran

.env                  configuration (PIN, port, clés API) — à créer depuis .env.example (jamais commité)
.env.example          exemple de configuration
.gitignore            ignore node_modules/, .env, logs/, *.log
config.json           apps, projets, thème, UI, processus protégés, inactivité, capture d'écran
package.json          dépendances et scripts (start, setup, start:background, check, test)
package-lock.json     verrouillage des dépendances (commité)
logs/                 journaux du serveur si lancé via start.ps1 (optionnel)
logs/audit.log        journal d'audit (rotation 1 Mo / 5 fichiers)
README.md             ce fichier
```

## Tests

```bash
npm run check   # vérification de syntaxe de tous les fichiers JS
npm test        # démarre un serveur de test (port 3199, PIN de test) et vérifie de bout en bout :
                # login bon/mauvais PIN, PIN numérique, session, monitoring, processus,
                # processus protégés, WebSocket authentifié et rejeté, volume réel, apps,
                # verrouillage/déverrouillage, capture d'écran, journal d'audit
```
