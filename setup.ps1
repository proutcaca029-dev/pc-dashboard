param(
  [switch]$HardenAcl,
  [switch]$KeepSecrets,
  [switch]$SkipInstall,
  [switch]$Check,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
Set-Location -LiteralPath $Root -ErrorAction Stop

$EnvFile = Join-Path $Root '.env'
$ExampleFile = Join-Path $Root '.env.example'
$LockFile = Join-Path $Root 'package-lock.json'
$LogDir = Join-Path $Root 'logs'
$PidFile = Join-Path $LogDir 'server.pid'

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-SecretSafe([string]$label) { Write-Host "  $label : [masque] (non affiche en clair)" }

# --- 1. Version PowerShell (5.1 et 7+) ---
$psVersion = $PSVersionTable.PSVersion
Write-Host "PowerShell : $($psVersion.Major).$($psVersion.Minor).$($psVersion.Build) ($($PSVersionTable.Edition))"
if ($psVersion.Major -lt 5) {
  Write-Error "PowerShell 5.1 minimum requis. Version detectee : $psVersion"
  exit 1
}

# --- 2. ExecutionPolicy ---
$policy = (Get-ExecutionPolicy -List | Where-Object { $_.Scope -eq 'CurrentUser' } | Select-Object -First 1).Policy
if ($policy -eq 'Restricted') {
  Write-Warning "ExecutionPolicy est 'Restricted' (utilisateur courant). Les scripts locaux sont bloques."
  Write-Host "Pour debloquer sans affaiblir la securite systeme :"
  Write-Host "  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned"
  Write-Host "Ou executez ponctuellement : powershell -ExecutionPolicy Bypass -File setup.ps1"
}

# --- 3. Node.js / npm minimum ---
function Test-NodePrerequisites {
  $nodeCmd = Get-Command 'node.exe' -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Write-Error "Node.js introuvable. Installez Node.js 20+ (https://nodejs.org) puis relancez."
    exit 1
  }
  $nodeVerRaw = & node --version 2>$null
  if (-not $nodeVerRaw) { Write-Error "Impossible de lire la version de Node.js."; exit 1 }
  $nodeVer = [version]($nodeVerRaw -replace '^v','')
  if ($nodeVer -lt [version]'20.0.0') {
    Write-Error "Node.js 20+ requis. Version detectee : $nodeVer. Mettez a jour Node.js."
    exit 1
  }
  $npmVerRaw = & npm --version 2>$null
  if (-not $npmVerRaw) { Write-Error "npm introuvable."; exit 1 }
  $npmVer = [version]$npmVerRaw
  if ($npmVer -lt [version]'10.0.0') { Write-Warning "npm ancien ($npmVer). Mise a jour recommandee." }
  Write-Host "Node.js $nodeVer / npm $npmVer detectes."
  return $true
}

# --- 4. Detection instance deja en cours (avant toucher node_modules) ---
function Get-EnvPort {
  $port = 3000
  if (Test-Path -LiteralPath $EnvFile) {
    $line = Get-Content -LiteralPath $EnvFile -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\s*PORT=' } | Select-Object -First 1
    if ($line) {
      $v = ($line -split '=',2)[1].Trim().Trim('"').Trim("'")
      if ($v -match '^\d+$') { $port = [int]$v }
    }
  }
  return $port
}
function Test-DashboardRunning {
  if (Test-Path -LiteralPath $PidFile) {
    $pid = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ($pid -match '^\d+$' -and (Get-Process -Id ([int]$pid) -ErrorAction SilentlyContinue)) { return $true }
  }
  $port = Get-EnvPort
  try {
    $out = & netstat -ano 2>$null | Select-String ":$port " | Select-Object -First 1
    if ($out) {
      $parts = ($out.ToString() -split '\s+' | Where-Object { $_ })
      $pidNet = $parts[-1]
      if ($pidNet -match '^\d+$') {
        $p = Get-Process -Id ([int]$pidNet) -ErrorAction SilentlyContinue
        if ($p -and $p.ProcessName -eq 'node') { return $true }
      }
    }
  } catch {}
  return $false
}
$dashboardRunning = Test-DashboardRunning
if ($dashboardRunning) {
  Write-Host "Instance du dashboard detectee (en cours) : aucune suppression de node_modules ne sera faite."
}

# --- 5. Mode Check / DryRun ---
if ($Check -or $DryRun) {
  Write-Host "=== MODE VERIFICATION (aucun changement) ==="
  Test-NodePrerequisites
  if (-not (Test-Path -LiteralPath $EnvFile)) { Write-Host ".env : absent (sera cree depuis .env.example)" }
  else { Write-Host ".env : present (ne sera pas ecrase)" }
  if (-not (Test-Path -LiteralPath $LockFile)) { Write-Host "package-lock.json : absent (npm install sera utilise)" }
  else { Write-Host "package-lock.json : present (npm ci sera prefere)" }
  Write-Host "Verification terminee."
  exit 0
}

# --- 6. Installation dependances (npm ci / npm install avec fallback) ---
if (-not $SkipInstall) {
  if (-not (Test-NodePrerequisites)) { exit 1 }
  $installOk = $false
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      if (Test-Path -LiteralPath $LockFile) {
        Write-Host "Installation exacte (npm ci) - tentative $attempt/3..."
        & npm ci --no-audit --no-fund
      } else {
        Write-Host "Installation des dependances (npm install) - tentative $attempt/3..."
        & npm install --no-audit --no-fund
      }
      if ($LASTEXITCODE -eq 0) { $installOk = $true; break }
      Write-Warning "npm a echoue (code $LASTEXITCODE) - tentative $attempt/3."
      if ($attempt -eq 1) { & npm cache clean --force 2>$null | Out-Null; Write-Host "Cache npm nettoye, nouvelle tentative..." }
      elseif ($attempt -eq 2) { Write-Warning "EBUSY/EPERM possible : un node.exe peut verrouiller des fichiers. Arretez toute instance du dashboard avant de relancer." }
      Start-Sleep -Seconds 2
    } catch {
      Write-Warning "Exception pendant npm : $($_.Exception.Message)"
      Start-Sleep -Seconds 2
    }
  }
  if (-not $installOk) {
    Write-Error "Installation des dependances echouee. Verifiez votre connexion internet, le cache npm et les droits d'acces au dossier."
    exit 1
  }
  Write-Host "Audit des dependances (critiques) :"
  & npm audit --omit=dev --audit-level=critical 2>&1 | ForEach-Object { Write-Host $_ }
}

# --- 7. .env : creation idempotente, UTF-8 sans BOM, secrets caches ---
if (-not (Test-Path -LiteralPath $EnvFile)) {
  if (-not (Test-Path -LiteralPath $ExampleFile)) {
    Write-Error ".env.example introuvable."; exit 1
  }
  $exampleContent = Get-Content -LiteralPath $ExampleFile -Raw -Encoding UTF8
  [System.IO.File]::WriteAllText($EnvFile, $exampleContent, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host ".env cree depuis .env.example (UTF-8 sans BOM)."
} else {
  Write-Host ".env present : ne sera pas ecrase. Complement des cles manquantes uniquement."
}

function New-CryptoDigits([int]$count) {
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = New-Object byte[] $count
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return -join ($bytes | ForEach-Object { $_ % 10 })
}
function New-CryptoAlnum([int]$count) {
  $chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  $bytes = New-Object byte[] $count
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}
function Test-WeakPin([string]$p) {
  if ([string]::IsNullOrWhiteSpace($p)) { return $true }
  if ($p.Length -lt 6) { return $true }
  if ($p -match '^\d+$' -and $p.Length -lt 8) { return $true }
  if ($p -in @('1234','0000','admin','password')) { return $true }
  return $false
}

$lines = @(Get-Content -LiteralPath $EnvFile -ErrorAction SilentlyContinue)
$pinLine = $lines | Where-Object { $_ -match '^\s*PIN=' } | Select-Object -First 1
$shellLine = $lines | Where-Object { $_ -match '^\s*SHELL_PIN=' } | Select-Object -First 1
$currentPin = if ($pinLine) { ($pinLine -split '=',2)[1].Trim().Trim('"').Trim("'") } else { '' }
$currentShell = if ($shellLine) { ($shellLine -split '=',2)[1].Trim().Trim('"').Trim("'") } else { '' }

$pinChanged = $false; $shellChanged = $false
if (-not $KeepSecrets) {
  if (Test-WeakPin $currentPin) { $newPin = New-CryptoDigits 8; $pinChanged = $true }
  if ([string]::IsNullOrWhiteSpace($currentShell) -or $currentShell.Length -lt 12) { $newShell = New-CryptoAlnum 24; $shellChanged = $true }
}

$out = @(); $pinFound = $false; $shellFound = $false
foreach ($line in $lines) {
  if ($line -match '^\s*PIN=') { $pinFound = $true; if ($pinChanged) { $out += "PIN=$newPin" } else { $out += $line } }
  elseif ($line -match '^\s*SHELL_PIN=') { $shellFound = $true; if ($shellChanged) { $out += "SHELL_PIN=$newShell" } else { $out += $line } }
  else { $out += $line }
}
if (-not $pinFound) { $out += "PIN=" + (if ($pinChanged) { $newPin } else { New-CryptoDigits 8 }) }
if (-not $shellFound) { $out += "SHELL_PIN=" + (if ($shellChanged) { $newShell } else { New-CryptoAlnum 24 }) }

[System.IO.File]::WriteAllLines($EnvFile, [string[]]$out, (New-Object System.Text.UTF8Encoding($false)))

Write-Host ''
Write-Host '.env verifie/mis a jour (mode idempotent) :'
if ($pinChanged -or -not $pinFound) { Write-SecretSafe 'PIN' } else { Write-Host '  PIN       : conserve (deja present)' }
if ($shellChanged -or -not $shellFound) { Write-SecretSafe 'SHELL_PIN' } else { Write-Host '  SHELL_PIN : conserve (deja defini)' }
Write-Host "  Les secrets ne sont jamais affiches en clair dans ce journal."
Write-Host ''

# --- 8. ACL NTFS restrictives (.env et logs/) ---
if ($HardenAcl) {
  try {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $admins = 'BUILTIN\Administrators'
    icacls $EnvFile /inheritance:r /grant:r "${me}:(F)" "SYSTEM:(F)" "${admins}:(RX)" | Out-Null
    icacls $LogDir /inheritance:r /grant:r "${me}:(M)" "SYSTEM:(M)" "${admins}:(RX)" | Out-Null
    Get-ChildItem -LiteralPath $LogDir -File -ErrorAction SilentlyContinue | ForEach-Object {
      icacls $_.FullName /inheritance:r /grant:r "${me}:(M)" "SYSTEM:(M)" "${admins}:(RX)" | Out-Null
    }
    Write-Host 'ACL durcies sur .env et logs/ (utilisateur courant + SYSTEM + Administrateurs).'
  } catch {
    Write-Warning "ACL non appliquees (droits insuffisants ou systeme de fichiers non NTFS) : $($_.Exception.Message)"
  }
}

if ($dashboardRunning) {
  Write-Host "Une instance du dashboard tourne encore. Redemarrez-la avec start.ps1 pour prendre en compte les nouveaux modules."
}
Write-Host 'Termine. Demarrez avec: .\start.ps1'
exit 0