# Lance le serveur du PC Dashboard (courant ou en arrière-plan avec journaux).
# Usage : start.ps1            -> lance le serveur en arrière-plan, logs dans logs/
#         start.ps1 -foreground -> lance le serveur en premier plan (terminal)
param(
  [switch]$Foreground
)
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot

if (-not (Test-Path 'node_modules')) {
  Write-Host 'Dépendances manquantes. Lancez setup.ps1 d''abord.' -ForegroundColor Red
  exit 1
}

New-Item -ItemType Directory -Path 'logs' -Force | Out-Null

if ($Foreground) {
  Write-Host 'Lancement du serveur en premier plan (Ctrl+C pour arrêter)...' -ForegroundColor Cyan
  Set-Location $Root
  node server/index.js
  exit $LASTEXITCODE
}

Start-Process node -ArgumentList 'server/index.js' -WorkingDirectory $Root -WindowStyle Hidden `
  -RedirectStandardOutput (Join-Path $Root 'logs\server-out.log') `
  -RedirectStandardError (Join-Path $Root 'logs\server-err.log')
Start-Sleep -Seconds 2
Write-Host 'Serveur démarré en arrière-plan. Journaux : logs\server-out.log et logs\server-err.log' -ForegroundColor Green
