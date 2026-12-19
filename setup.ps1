param(
  [switch]$HardenAcl,
  [switch]$KeepSecrets,
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$EnvFile = Join-Path $Root '.env'
$ExampleFile = Join-Path $Root '.env.example'
$LogDir = Join-Path $Root 'logs'

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function New-RandomDigits([int]$count) {
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = New-Object byte[] $count
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return -join ($bytes | ForEach-Object { $_ % 10 })
}

function New-RandomAlnum([int]$count) {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = New-Object byte[] $count
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}

function Test-WeakPin([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return $true }
  if ($p -eq '1234') { return $true }
  if ($p.Length -lt 6) { return $true }
  if ($p -match '^\d+$' -and $p.Length -lt 8) { return $true }
  return $false
}

if (-not (Test-Path -LiteralPath $EnvFile)) {
  Copy-Item -LiteralPath $ExampleFile -Destination $EnvFile
  Write-Host '.env cree depuis .env.example'
}

$lines = Get-Content -LiteralPath $EnvFile
$pinLine = $lines | Where-Object { $_ -match '^\s*PIN=' } | Select-Object -First 1
$shellLine = $lines | Where-Object { $_ -match '^\s*SHELL_PIN=' } | Select-Object -First 1
$currentPin = if ($pinLine) { ($pinLine -split '=', 2)[1] } else { '' }
$currentShell = if ($shellLine) { ($shellLine -split '=', 2)[1] } else { '' }

$newPin = $null
$newShell = $null
if (-not $KeepSecrets) {
  if (Test-WeakPin $currentPin) { $newPin = New-RandomDigits 8 }
  if ([string]::IsNullOrWhiteSpace($currentShell) -or $currentShell.Length -lt 12) { $newShell = New-RandomAlnum 24 }
}

$out = foreach ($line in $lines) {
  if ($line -match '^\s*PIN=') {
    if ($newPin) { "PIN=$newPin" } else { $line }
  } elseif ($line -match '^\s*SHELL_PIN=') {
    if ($newShell) { "SHELL_PIN=$newShell" } else { $line }
  } else {
    $line
  }
}
if (-not $pinLine) { $out += "PIN=" + ($(if ($newPin) { $newPin } else { New-RandomDigits 8 })) }
if (-not $shellLine) { $out += "SHELL_PIN=" + ($(if ($newShell) { $newShell } else { New-RandomAlnum 24 })) }
[System.IO.File]::WriteAllLines($EnvFile, [string[]]$out, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ''
Write-Host 'Cree/mis a jour .env :'
if ($newPin) { Write-Host ('  PIN       : ' + $newPin) } else { Write-Host '  PIN       : conserve (deja fort)' }
if ($newShell) { Write-Host '  SHELL_PIN : regenerate (24 caracteres)' } else { Write-Host '  SHELL_PIN : conserve (deja defini)' }
if (-not $KeepSecrets) {
  Write-Host '  Ces valeurs ne sont pas commitees et ne doivent pas etre envoyees dans un ticket.'
}
Write-Host ''

if (-not $SkipInstall) {
  $nodeOut = & node --version 2>$null
  $nodeVer = ($nodeOut -replace '^v', '')
  if ([version]$nodeVer -lt [version]'20.0.0') {
    Write-Error 'Node.js 20+ requis (detecte: ' + $nodeVer + '). Mise a jour Node avant de continuer.'
    exit 1
  }
  if (Test-Path -LiteralPath (Join-Path $Root 'package-lock.json')) {
    Write-Host 'Installation exacte depuis package-lock.json (npm ci)...'
    npm ci --no-audit --no-fund
  } else {
    Write-Host 'Installation des dependances (npm install)...'
    npm install --no-audit --no-fund
  }
  if ($LASTEXITCODE -ne 0) { Write-Error 'Installation npm en echec (' + $LASTEXITCODE + ').'; exit 1 }
  Write-Host 'Audit des dependances (critiques) :'
  npm audit --omit=dev --audit-level=critical 2>&1 | ForEach-Object { Write-Host $_ }
  if ($LASTEXITCODE -ne 0) { Write-Warning 'Des vulnerabilites critiques/elevees ont ete detectees par npm audit. Corrigez avant demarrage.' }
}

if ($HardenAcl) {
  $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $admins = 'BUILTIN\Administrators'
  icacls $EnvFile /inheritance:r /grant:r "${me}:(F)" "SYSTEM:(F)" "${admins}:(RX)" | Out-Null
  icacls $LogDir /inheritance:r /grant:r "${me}:(M)" "SYSTEM:(M)" "${admins}:(RX)" | Out-Null
  Get-ChildItem -LiteralPath $LogDir -File | ForEach-Object {
    icacls $_.FullName /inheritance:r /grant:r "${me}:(M)" "SYSTEM:(M)" "${admins}:(RX)" | Out-Null
  }
  Write-Host 'ACLS durciees sur .env et logs/ (utilisateur courant + SYSTEM + Administrators).'
  Write-Host 'Si le dashboard tourne comme un autre compte de service, executez setup.ps1 avec ce compte ou ajustez les ACL.'
}

Write-Host 'Termine. Demarrez avec: .\start.ps1'