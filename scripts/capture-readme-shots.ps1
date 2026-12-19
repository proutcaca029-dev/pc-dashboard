<#
.SYNOPSIS
    Genere les captures du README (docs/shots/monitoring.png et agents-shell.png)
    a partir de l'API locale du dashboard.

.DESCRIPTION
    - Sauvegarde config.json, active screenshot.enabled (requireShellPin=true),
      demarre une instance temporaire sur un port local libre, se connecte via
      /api/login, capture via /api/screenshot (X-Shell-Pin + Authorization Bearer),
      puis restaure config.json et arrete l'instance dans un bloc finally.
    - La premiere capture (monitoring) est prise immediatement.
    - Pour la seconde (agents-shell), le script affiche l'URL et demande a
      l'operateur d'afficher l'onglet Agents IA / le shell a l'ecran, puis
      attend et capture.
    - Les identifiants sont saisis au clavier (masques) et ne sont jamais ecrits
      sur disque ni affiches.

.EXAMPLE
    .\scripts\capture-readme-shots.ps1
#>
[CmdletBinding()]
param(
  [string]$OutputDir = (Join-Path (Split-Path $PSScriptRoot -Parent) 'docs/shots'),
  [int]$SecondWaitSeconds = 8
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $root 'config.json'

function Read-Secret([string]$Prompt) {
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Get-FreePort {
  $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
  try {
    $listener.Start()
    return ([int]$listener.LocalEndpoint.Port)
  } finally {
    $listener.Stop()
  }
}

function Invoke-Capture {
  param(
    [string]$BaseUri,
    [string]$Token,
    [string]$ShellPin,
    [string]$OutputPath
  )
  $resp = Invoke-WebRequest -Method Post -Uri "$BaseUri/api/screenshot" `
    -ContentType 'application/json; charset=utf-8' -Body '{}' `
    -Headers @{ 'X-Shell-Pin' = $ShellPin; Authorization = "Bearer $Token" } `
    -TimeoutSec 30 -UseBasicParsing
  $json = $resp.Content | ConvertFrom-Json
  if (-not $json.ok -or [string]::IsNullOrWhiteSpace($json.image)) {
    throw ("Capture refusee: " + $json.error)
  }
  $prefix = 'data:image/png;base64,'
  if (-not $json.image.StartsWith($prefix)) { throw 'Format de capture inattendu (PNG data URI attendu)' }
  $bytes = [Convert]::FromBase64String($json.image.Substring($prefix.Length))
  if ($bytes.Length -lt 10000 -or $bytes[0] -ne 0x89 -or $bytes[1] -ne 0x50 -or $bytes[2] -ne 0x4E -or $bytes[3] -ne 0x47) {
    throw 'Capture invalide (signature PNG absente)'
  }
  $parent = Split-Path -Parent $OutputPath
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
  }
  [IO.File]::WriteAllBytes($OutputPath, $bytes)
  return $bytes.Length
}

if (-not (Test-Path -LiteralPath $configPath)) { throw "config.json introuvable : $configPath" }

$pin = Read-Secret 'PIN du dashboard (base) :'
$shellPin = Read-Secret 'Second facteur (PIN shell) :'
if ([string]::IsNullOrWhiteSpace($pin) -or [string]::IsNullOrWhiteSpace($shellPin)) {
  throw 'PIN et second facteur sont requis.'
}

$configBytes = [IO.File]::ReadAllBytes($configPath)
$proc = $null
try {
  $config = [IO.File]::ReadAllText($configPath) | ConvertFrom-Json
  if ($null -eq $config.screenshot) {
    $config | Add-Member -NotePropertyName screenshot -NotePropertyValue (pscustomobject@{
      enabled = $true
      requireShellPin = $true
    }) -Force
  } else {
    $config.screenshot | Add-Member -NotePropertyName enabled -NotePropertyValue $true -Force
    $config.screenshot | Add-Member -NotePropertyName requireShellPin -NotePropertyValue $true -Force
  }
  $tempConfig = $config | ConvertTo-Json -Depth 20
  [IO.File]::WriteAllText($configPath, $tempConfig, (New-Object System.Text.UTF8Encoding($false)))

  $port = Get-FreePort
  $node = (Get-Command node -ErrorAction Stop).Source
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $node
  $psi.Arguments = 'server\index.js'
  $psi.WorkingDirectory = $root
  $psi.UseShellExecute = $false
  $psi.EnvironmentVariables['PORT'] = [string]$port
  $psi.EnvironmentVariables['HOST'] = '127.0.0.1'
  $psi.EnvironmentVariables['PIN'] = $pin
  $psi.EnvironmentVariables['SHELL_PIN'] = $shellPin
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  if (-not $proc.Start()) { throw 'Impossible de demarrer l instance temporaire.' }

  $base = "http://127.0.0.1:$port"
  $ready = $false
  for ($i = 0; $i -lt 100; $i++) {
    Start-Sleep -Milliseconds 200
    try {
      $health = Invoke-WebRequest -Uri "$base/api/health" -UseBasicParsing -TimeoutSec 2
      if ($health.StatusCode -eq 200) { $ready = $true; break }
    } catch {
      # le serveur demarre encore
    }
  }
  if (-not $ready) { throw 'Le serveur temporaire n a pas repondu sur /api/health.' }

  $login = Invoke-RestMethod -Method Post -Uri "$base/api/login" `
    -ContentType 'application/json; charset=utf-8' `
    -Body (@{ pin = $pin } | ConvertTo-Json) -TimeoutSec 5
  if (-not $login.token) { throw 'Login echoue (token absent).' }

  New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
  $monitoring = Join-Path $OutputDir 'monitoring.png'
  $agents = Join-Path $OutputDir 'agents-shell.png'

  $size = Invoke-Capture -BaseUri $base -Token $login.token -ShellPin $shellPin -OutputPath $monitoring
  Write-Host ("OK  {0} ({1} Ko)" -f $monitoring, [math]::Round($size / 1KB))

  Write-Host ''
  Write-Host 'Second capture (agents-shell) : affichez le tableau de bord sur l ecran de ce PC.'
  Write-Host "URL : $base  (connectez-vous avec le PIN, puis passez a l onglet Agents IA / le shell)."
  try { Start-Process $base } catch { }
  Write-Host 'Passez a l affichage souhaite, puis revenez ici et appuyez sur Entree.'
  Read-Host 'Appuyez sur Entree quand l ecran est pret' | Out-Null
  if ($SecondWaitSeconds -gt 0) { Start-Sleep -Seconds $SecondWaitSeconds }
  $size2 = Invoke-Capture -BaseUri $base -Token $login.token -ShellPin $shellPin -OutputPath $agents
  Write-Host ("OK  {0} ({1} Ko)" -f $agents, [math]::Round($size2 / 1KB))
}
finally {
  if ($proc -and -not $proc.HasExited) {
    taskkill /PID $proc.Id /T /F | Out-Null
    try { $proc.WaitForExit(5000) | Out-Null } catch { }
  }
  [IO.File]::WriteAllBytes($configPath, $configBytes)
}