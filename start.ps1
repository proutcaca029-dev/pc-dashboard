param([switch]$Foreground)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$LogDir = Join-Path $Root 'logs'
$PidFile = Join-Path $LogDir 'server.pid'
$OutLog = Join-Path $LogDir 'server-out.log'
$ErrLog = Join-Path $LogDir 'server-err.log'
$EnvFile = Join-Path $Root '.env'

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Get-Port {
  if ($env:PORT) { return [int]$env:PORT }
  if (Test-Path -LiteralPath $EnvFile) {
    $line = Get-Content -LiteralPath $EnvFile | Where-Object { $_ -match '^\s*PORT=' } | Select-Object -First 1
    if ($line) {
      $v = ($line -split '=', 2)[1].Trim().Trim('"').Trim("'")
      if ($v -match '^\d+$') { return [int]$v }
    }
  }
  return 3000
}

function Rotate-Log([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { return }
  if ((Get-Item -LiteralPath $file).Length -lt 5MB) { return }
  $old = $file + '.1'
  if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force }
  Move-Item -LiteralPath $file -Destination $old -Force
}

function Test-Health([int]$port) {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

$port = Get-Port

if (-not $Foreground) {
  if (Test-Path -LiteralPath $PidFile) {
    $oldPid = (Get-Content -LiteralPath $PidFile -Raw).Trim()
    if ($oldPid -match '^\d+$' -and (Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue)) {
      Write-Host 'Le dashboard semble deja demarre (PID ' + $oldPid + '). Arretez-le ou supprimez ' + $PidFile + ' si c est un PID obsolete.'
      exit 1
    }
    Remove-Item -LiteralPath $PidFile -Force
  }

  Rotate-Log $OutLog
  Rotate-Log $ErrLog

  $proc = Start-Process -FilePath 'node' `
    -ArgumentList 'server\index.js' `
    -WorkingDirectory $Root `
    -WindowStyle Hidden `
    -RedirectStandardOutput $OutLog `
    -RedirectStandardError $ErrLog `
    -PassThru
  Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ASCII

  Start-Sleep -Seconds 2
  if (Test-Health $port) {
    Write-Host ('Dashboard demarre : http://127.0.0.1:' + $port + ' (PID ' + $proc.Id + ')')
    Write-Host 'Logs : ' + $OutLog + ' / ' + $ErrLog
  } else {
    Write-Warning 'Le serveur ne repond pas encore. Verifiez logs\server-err.log (PIN invalide, port deja utilise, etc.).'
    if (Test-Path -LiteralPath $ErrLog) {
      Write-Host '--- dernieres lignes ---'
      Get-Content -LiteralPath $ErrLog -Tail 20
    }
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