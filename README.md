# PC Dashboard

Tableau de bord de controle PC Windows accessible depuis votre telephone sur le reseau local (PWA, plein ecran). Monitoring temps reel (CPU, RAM, GPU, reseau, disques, processus), controle de session (veille, verrouillage, arret/redemarrage), media (volume CoreAudio), capture d'ecran, journal d'audit et acces a Kilo.

## Aperçu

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

1. Installez **Node.js LTS** : https://nodejs.org
2. Double-cliquez sur **`setup.ps1`** (si Windows bloque : clic droit -> « Executer avec PowerShell »).
3. Lancez **`npm start`** (ou double-cliquez sur `start.ps1`).
4. Ouvrez l'URL affichee (ou flashez le QR code) sur votre telephone et saisissez le PIN.
5. Ajoutez a l'ecran d'accueil : Safari -> Partager -> « Sur l'ecran d'accueil ».

## Configuration

**`.env`** (a la racine, non commite) :
- `PIN=` : code d'acces (changez la valeur par defaut `1234`)
- `PORT=` : port du serveur (defaut `3000`)
- `SESSION_SECRET=` : secrete de session (chaine aleatoire)
- `SHELL_PIN=` : PIN pour verrouiller/deverrouiller l'ecran (securite/inactivite, vide = desactive)
- `CLAUDE_API_KEY=`, `CLINE_API_KEY=`, `CUSTOM_AGENT_URL=`, `CUSTOM_AGENT_KEY=` : clefs agents IA (optionnel)

Le PIN est rechauffé a chaud : modifiez `.env` et enregistrez, aucune reconnexion requise (le port demande un redemarrage).

**`config.json`** :
- `inactivityLockMinutes` : minutes d'inactivite avant verrouillage automatique
- `screenshot.enabled` : active/desactive la capture d'ecran (defaut `false`)
- `apps` : applications lançables depuis le dashboard
- `protectedProcesses` : processus interdits a l'arret

## Logs de MAJ

**v2.0.1** :
- README simplifie et installeur allège
- Release GitHub v2.0.1 publie

**v2.0.0** :
- Journal d'audit (`logs/audit.log`, rotation 1 Mo / 5 fichiers, acces protege)
- Capture d'ecran (`POST /api/screenshot`, base64 en memoire, jamais sur disque, 1 capture/5s)
- Verrouillage par inactivite + ecran de verrouillage PIN
- Blocage apres 5 PIN erronés (30s)
- Token de session verifie sur toutes les routes et le WebSocket

## Securite

N'exposez jamais ce serveur sur Internet — reseau local uniquement. Ne faites aucune redirection de port sur votre box. L'onglet Kilo donne un acces shell complet au PC a quiconque connait le PIN.

## Scripts utiles

- `npm start` : lancer le serveur
- `npm run check` : verifier la syntaxe des fichiers JS
- `npm test` : tests bout-en-bout
