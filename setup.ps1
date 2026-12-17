# Script d'installation et de configuration initiale du PC Dashboard.
# Usage : double-clic sur setup.ps1, ou exécutez depuis PowerShell :
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1
# Après le setup, lancez : npm start

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot

function Write-Header($t) {
  Write-Host ''
  Write-Host '== ' + $t + ' ==' -ForegroundColor Cyan
}
function Write-Ok($t) { Write-Host '  [OK] ' + $t -ForegroundColor Green }
function Write-Warn($t) { Write-Host '  [!] ' + $t -ForegroundColor Yellow }
function Write-Err($t) { Write-Host '  [X] ' + $t -ForegroundColor Red }

Write-Header 'PC Dashboard — installation'
Write-Host 'Dossier : ' + $Root

Write-Header '1. Vérifier Node.js'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Err 'Node.js introuvable. Installez-le depuis https://nodejs.org (version LTS) puis relancez ce script.'
  exit 1
}
if (-not $npmCmd) {
  Write-Err 'npm introuvable (installation incomplète de Node.js). Réinstallez Node.js et relancez.'
  exit 1
}
$nodeVersion = (& node --version 2>$null) -join ''
Write-Ok "Node.js : $nodeVersion"
if ($nodeVersion -match '^v(\d+)') {
  $major = [int]$Matches[1]
  if ($major -lt 20) {
    Write-Warn 'Node.js est en v' + $major + '. Ce projet recommande Node.js 20 ou plus.'
  }
}

Write-Header '2. Installer les dépendances npm'
if (Test-Path 'node_modules') {
  Write-Ok 'Dossier node_modules déjà présent (mise à jour possible).'
}
npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) {
  Write-Err "Échec de 'npm install'. Vérifiez votre connexion Internet et relancez."
  exit 1
}
Write-Ok 'Dépendances installées.'

Write-Header '3. Créer le fichier .env'
if (Test-Path '.env') {
  Write-Ok '.env existe déjà (votre configuration sera conservée).'
} else {
  if (-not (Test-Path '.env.example')) {
    Write-Err '.env.example introuvable.'
    exit 1
  }
  Copy-Item '.env.example' '.env'
  # Générer un PIN de 4 chiffres aléatoire si le .env.example en contient un par défaut
  $pin = Get-Random -Minimum 1000 -Maximum 9999
  (Get-Content '.env' -Raw) -replace '^PIN=.*$', 'PIN=' + $pin | Set-Content '.env' -Encoding utf8
  Write-Ok '.env créé avec un PIN aléatoire : ' + $pin
  Write-Host ''
  Write-Host '   >>> Noter ce PIN (il est aussi affiché au lancement du serveur) <<<' -ForegroundColor Yellow
  Write-Host '   >>> Vous pouvez le changer plus tard dans .env <<<' -ForegroundColor Yellow
}

Write-Header '4. Configurer le port (optionnel)'
$port = 3000
if (Test-Path '.env') {
  $line = Get-Content '.env' | Where-Object { $_ -match '^PORT=' }
  if ($line) { $port = ($line -replace 'PORT=', '').Trim() }
}
Write-Ok "Port : $port"

Write-Header '5. Prêt'
Write-Host ''
Write-Host 'Pour démarrer le serveur :' -ForegroundColor White
Write-Host '  npm start' -ForegroundColor Green
Write-Host ''
Write-Host 'Une fois démarré, ouvrez l''URL affichée (ou le QR code) sur votre téléphone et saisissez le PIN.' -ForegroundColor White
Write-Host ''
Write-Host 'Attention : n''exposez jamais ce serveur hors de votre réseau local. Le dashboard permet de contrôler le PC (si vous le laissez ouvert, toute personne sur le Wi-Fi avec le PIN peut le contrôler).' -ForegroundColor Yellow
Write-Host ''
