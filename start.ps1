param(
  [switch]$Foreground,
  [switch]$Restart,
  [switch]$Check,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
Set-Location -LiteralPath $Root -ErrorAction Stop

$LogDir = Join-Path $Root 'logs'
$PidFile = Join-Path $LogDir 'server.pid'
$OutLog = Join-Path $LogDir 'server-out.log'
$ErrLog = Join-Path $LogDir 'server-err.log'
$EnvFile = Join-Path $Root '.env'

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# --- Encodage UTF-8 pour accents / QR code ---
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
try { chcp 65001 | Out-Null } catch {}

function Get-Port {
  if ($env:PORT) { return [int]$env:PORT }
  if (Test-Path -LiteralPath $EnvFile) {
    $line = Get-Content -LiteralPath $EnvFile | Where-Object { $_ -match '^\s*PORT=' } | Select-Object -First 1
    if ($line) {
      $v = ($line -split '=',2)[1].Trim().Trim('"').Trim("'")
      if ($v -match '^\d+$') { return [int]$v }
    }
  }
  return 3000
}
function Get-BindHost {
  if ($env:HOST) { return $env:HOST }
  if (Test-Path -LiteralPath $EnvFile) {
    $line = Get-Content -LiteralPath $EnvFile | Where-Object { $_ -match '^\s*HOST=' } | Select-Object -First 1
    if ($line) { return (($line -split '=',2)[1].Trim().Trim('"').Trim("'")) }
  }
  return '127.0.0.1'
}
function Rotate-Log([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { return }
  if ((Get-Item -LiteralPath $file).Length -lt 5MB) { return }
  $old = $file + '.1'
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force }
  Move-Item -LiteralPath $file -Destination $old -Force
}
function Test-Health([int]$port, [int]$timeoutSec = 2) {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -UseBasicParsing -TimeoutSec $timeoutSec
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}
function Get-DashboardNodeProcesses {
  $result = @()
  foreach ($p in Get-Process -Name 'node' -ErrorAction SilentlyContinue) {
    try {
      $path = $p.Path
      if ($path -and $path -like "*$Root*") { $result += $p }
    } catch {}
  }
  foreach ($p in Get-Process -Name 'powershell' -ErrorAction SilentlyContinue) {
    try {
      $wmi = Get-CimInstance Win32_Process -Filter "ProcessId = $($p.Id)" -ErrorAction SilentlyContinue
      if ($wmi.CommandLine -like '*metrics-worker*') { $result += $p }
    } catch {}
  }
  return $result
}
function Test-PortOccupied([int]$port) {
  try {
    $out = & netstat -ano 2>$null | Select-String ":$port " | Select-Object -First 1
    return ($null -ne $out)
  } catch { return $false }
}
function Stop-DashboardProcesses {
  $port = Get-Port
  $procs = Get-DashboardNodeProcesses
  foreach ($p in $procs) {
    try { Write-Host "Arret du processus $($p.ProcessName) (PID $($p.Id)) ..."; $p.CloseMainWindow() | Out-Null; Start-Sleep -Seconds 1; if (-not $p.HasExited) { $p.Kill() } } catch {}
  }
  if (Test-Path -LiteralPath $PidFile) {
    $pid = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
    if ($pid -match '^\d+$') {
      try { $p = Get-Process -Id ([int]$pid) -ErrorAction SilentlyContinue; if ($p) { $p.CloseMainWindow() | Out-Null; Start-Sleep -Seconds 1; if (-not $p.HasExited) { $p.Kill() } } } catch {}
    }
    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
  }
}

$port = Get-Port
$bindHost = Get-BindHost

# --- Mode Check / DryRun ---
if ($Check -or $DryRun) {
  Write-Host "=== MODE VERIFICATION (aucun changement) ==="
  if (-not (Test-Path -LiteralPath $EnvFile)) { Write-Host ".env : ABSENT" } else { Write-Host ".env : present" }
  Write-Host "Port configure : $port (HOST=$bindHost)"
  if ($bindHost -eq '0.0.0.0') { Write-Warning "HOST=0.0.0.0 expose le dashboard sur toutes les interfaces (LAN). Utilisez 127.0.0.1 pour un usage local uniquement." }
  $occ = Test-PortOccupied $port
  Write-Host "Port $port occupe : $occ"
  if (Test-Path -LiteralPath $PidFile) { Write-Host "PID file : present ($(Get-Content -LiteralPath $PidFile -Raw))" } else { Write-Host "PID file : absent" }
  Write-Host "Verification terminee."
  exit 0
}

# --- Gestion des processus / port ---
if ($Restart) {
  Write-Host "Redemarrage demande : arret des instances orphelines sur le port $port..."
  Stop-DashboardProcesses
  Start-Sleep -Seconds 2
}
if (Test-PortOccupied $port) {
  Write-Error "Le port $port est deja occupe par un autre processus. Liberer le port ou changer PORT dans .env, puis relancer."
  exit 1
}
if (Test-Path -LiteralPath $PidFile) {
  $oldPid = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue).Trim()
  if ($oldPid -match '^\d+$' -and (Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue)) {
    Write-Error "Le dashboard semble deja demarre (PID $oldPid). Utilisez .\start.ps1 -Restart pour redemarrer, ou supprimez $PidFile si le PID est obsolete."
    exit 1
  }
  Remove-Item -LiteralPath $PidFile -Force
}

# --- Lancement ---
Rotate-Log $OutLog
Rotate-Log $ErrLog

if (-not $Foreground) {
  $proc = Start-Process -FilePath 'node' `
    -ArgumentList 'server\index.js' `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutLog `
    -RedirectStandardError $ErrLog `
    -PassThru
  Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding UTF8

  # Attendre la sante reelle avec timeout
  $timeoutSec = 30
  $elapsed = 0
  $healthy = $false
  while ($elapsed -lt $timeoutSec) {
    if (Test-Health $port) { $healthy = $true; break }
    Start-Sleep -Seconds 1
    $elapsed++
  }
  if ($healthy) {
    Write-Host ''
    Write-Host "Dashboard demarre : http://127.0.0.1:$port (PID $($proc.Id))"
    if ($bindHost -eq '0.0.0.0') {
      Write-Warning "HOST=0.0.0.0 : acces LAN detecte. Verifiez que le pare-feu Windows autorise le port $port uniquement sur les reseaux de confiance. Aucune redirection de port n'est configuree."
    }
    Write-Host "Logs : $OutLog / $ErrLog"
  } else {
    Write-Warning "Le serveur ne repond pas au bout de $timeoutSec secondes."
    if (Test-Path -LiteralPath $ErrLog) {
      Write-Host '--- dernieres lignes d erreur ---'
      Get-Content -LiteralPath $ErrLog -Tail 30 -ErrorAction SilentlyContinue
    }
    Write-Host '--- dernieres lignes de sortie ---'
    Get-Content -LiteralPath $OutLog -Tail 30 -ErrorAction SilentlyContinue
    exit 1
  }
} else {
  Push-Location $Root
  try {
    node server\index.js
  } finally {
    Pop-Location
    if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue }
  }
}
exit 0