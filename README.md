# PC Dashboard

Tableau de bord de contrôle PC Windows accessible depuis votre téléphone sur le réseau local (PWA, plein écran).

## Installation rapide (Windows)

1. Installez **Node.js LTS** : https://nodejs.org
2. Double-cliquez sur **`setup.ps1`** (si Windows bloque : clic droit → « Exécuter avec PowerShell »).
3. Lancez **`npm start`** (ou double-cliquez sur `start.ps1`).
4. Ouvrez l'URL affichée (ou flashez le QR code) sur votre téléphone et saisissez le PIN.
5. Ajoutez à l'écran d'accueil : Safari → Partager → « Sur l'écran d'accueil ».

## Configuration

- `.env` : `PIN=` (changez le PIN par défaut `1234`), `PORT=`
- `config.json` : `inactivityLockMinutes`, `screenshot.enabled` (désactivé par défaut), `apps`, `protectedProcesses`

## Sécurité

N'exposez jamais ce serveur sur Internet — réseau local uniquement. Après 5 PIN erronés, la connexion est bloquée 30 secondes.

## Scripts utiles

- `npm start` — lancer le serveur
- `npm run check` — vérifier la syntaxe des fichiers JS
- `npm test` — tests bout-en-bout

## Fonctionnalités

Monitoring CPU/RAM/GPU/réseau/disques, gestion des processus, média (volume système CoreAudio), actions rapides (verrouiller, veille, éteindre, redémarrer, lancer une app), capture d'écran, journal d'audit, verrouillage par inactivité, accès à Kilo depuis l'onglet dédié.
