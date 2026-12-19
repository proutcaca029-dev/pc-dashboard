# Script d'installation initiale du PC Dashboard.
# Double-clic sur setup.ps1, ou : powershell -ExecutionPolicy Bypass -File .\setup.ps1
# Après le setup : npm start

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot

function Write-Ok($t) { Write-Host '  [OK] ' + $t -ForegroundColor Green }
function Write-Err($t) { Write-Host '  [X] ' + $t -ForegroundColor Red }
function Write-Warn($t) { Write-Host '  [!] ' + $t -ForegroundColor Yellow }

Write-Host ''
Write-Host '== PC Dashboard — installation ==' -ForegroundColor Cyan
Write-Host 'Dossier : ' + $Root
Write-Host ''

# 1. Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$npmCmd = Get-Command npm -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Err 'Node.js introuvable. Installez-le depuis https://nodejs.org (LTS) puis relancez.'
  exit 1
}
if (-not $npmCmd) {
  Write-Err 'npm introuvable. Réinstallez Node.js et relancez.'
  exit 1
}
Write-Ok "Node.js : $((& node --version 2>$null) -join '')"

# 2. Dépendances
Write-Host ''
Write-Host 'Installation des dépendances npm...' -ForegroundColor White
npm install --no-audit --no-fund
if ($LASTEXITCODE -ne 0) {
  Write-Err "Echec de 'npm install'. Verifiez votre connexion Internet et relancez."
  exit 1
}
Write-Ok 'Dependances installees.'

# 3. Fichier .env
if (-not (Test-Path '.env')) {
  if (-not (Test-Path '.env.example')) {
    Write-Err '.env.example introuvable.'
    exit 1
  }
  Copy-Item '.env.example' '.env'
  $pin = Get-Random -Minimum 1000 -Maximum 9999
  (Get-Content '.env' -Raw) -replace '^PIN=.*$', ('PIN=' + $pin) | Set-Content '.env' -Encoding utf8
  Write-Host ''
  Write-Host '   >>> PIN genere : ' + $pin + '  (noter ce PIN)' -ForegroundColor Yellow
  Write-Host '   >>> Vous pouvez le changer plus tard dans .env' -ForegroundColor Yellow
} else {
  Write-Ok '.env existe deja (configuration conservee).'
}

Write-Host ''
Write-Host 'Pour demarrer le serveur :' -ForegroundColor White
Write-Host '  npm start' -ForegroundColor Green
Write-Host ''
Write-Host 'Attention : n exposez jamais ce serveur hors de votre reseau local.' -ForegroundColor Yellow
Write-Host ''
