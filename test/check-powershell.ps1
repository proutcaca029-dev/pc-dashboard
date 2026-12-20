param([switch]$FailOnAudit)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$failures = New-Object System.Collections.Generic.List[string]

function Fail($msg) { $script:failures.Add($msg) }

# 1) Syntaxe PowerShell (parser, pas execution)
$psFiles = Get-ChildItem -Path $root -Recurse -File -Filter *.ps1 |
  Where-Object { $_.FullName -notmatch '\\node_modules\\' }
foreach ($f in $psFiles) {
  $tokens = $null
  $parseErrors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$tokens, [ref]$parseErrors) | Out-Null
  foreach ($e in $parseErrors) {
    Fail(("PS syntax {0}:{1}: {2}" -f $f.Name, $e.Extent.StartLineNumber, $e.Message))
  }
}

# 2) Secrets / valeurs par defaut / chemins en dur
$envExample = Join-Path $root '.env.example'
if (Test-Path $envExample) {
  $envText = Get-Content -LiteralPath $envExample -Raw
  if ($envText -match '(?m)^PIN[ \t]*=[ \t]*1234[ \t]*$') { Fail '.env.example: PIN=1234 (defaut faible)' }
  if ($envText -match '(?m)^SHELL_PIN[ \t]*=[ \t]*\S') { Fail '.env.example: SHELL_PIN doit etre vide (genere par setup.ps1)' }
}

$setup = Join-Path $root 'setup.ps1'
if (Test-Path $setup) {
  $setupText = Get-Content -LiteralPath $setup -Raw
  if ($setupText -match 'Get-Random') { Fail 'setup.ps1: Get-Random utilise pour un secret (utiliser RandomNumberGenerator)' }
  if ($setupText -match 'New-Object Random') { Fail 'setup.ps1: RNG non cryptographique' }
}

$configPath = Join-Path $root 'config.json'
if (Test-Path $configPath) {
  try { $cfg = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json } catch { Fail ("config.json invalide: " + $_.Exception.Message) }
  if ($cfg) {
    foreach ($p in @($cfg.projects)) {
      if ($p.path -match 'F:\\pc-dashboard') { Fail 'config.json: chemin en dur F:\pc-dashboard (utiliser "." ou un chemin parametrable)' }
    }
  }
}

# 3) Scripts lifecycle install (supplies chain)
$pkgPath = Join-Path $root 'package.json'
if (Test-Path $pkgPath) {
  $pkg = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
  foreach ($s in @('preinstall', 'postinstall', 'prepare')) {
    if ($pkg.PSObject.Properties.Name -contains $s -and $pkg.$s) {
      Fail "package.json: script lifecycle '$s' present (eviter l'execution automatique a l'installation)"
    }
  }
  if ($pkg.scripts -and $pkg.scripts.check -notmatch 'node --check') {
    Fail 'package.json: npm run check doit inclure node --check'
  }
}

# 4) Scripts setup.ps1 / start.ps1 (secrets, sante, encodage)
$setup = Join-Path $root 'setup.ps1'
$start = Join-Path $root 'start.ps1'
if (Test-Path $setup) {
  $setupText = Get-Content -LiteralPath $setup -Raw
  if ($setupText -match 'Get-Random') { Fail 'setup.ps1: Get-Random utilise pour un secret (utiliser RandomNumberGenerator)' }
  if ($setupText -notmatch 'System\.Security\.Cryptography\.RandomNumberGenerator') { Fail 'setup.ps1: [System.Security.Cryptography.RandomNumberGenerator] absent' }
  if ($setupText -notmatch '\[switch\]\$Check') { Fail 'setup.ps1: parametre -Check manquant' }
  if ($setupText -notmatch '\[switch\]\$DryRun') { Fail 'setup.ps1: parametre -DryRun manquant' }
  if ($setupText -notmatch 'Set-Location') { Fail 'setup.ps1: Set-Location manquant' }
  if ($setupText -notmatch '\$PSScriptRoot') { Fail 'setup.ps1: $PSScriptRoot non utilise' }
  if ($setupText -match 'PIN\s*:.*\$newPin') { Fail 'setup.ps1: PIN affiche en clair (utiliser Write-SecretSafe / [masque])' }
  if ($setupText -match 'New-Object Random') { Fail 'setup.ps1: RNG non cryptographique (New-Object Random)' }
}
if (Test-Path $start) {
  $startText = Get-Content -LiteralPath $start -Raw
  if ($startText -notmatch '\[switch\]\$Restart') { Fail 'start.ps1: parametre -Restart manquant' }
  if ($startText -notmatch 'Test-Health') { Fail 'start.ps1: Test-Health manquant' }
  if ($startText -notmatch 'while\s*\(') { Fail 'start.ps1: boucle d attente autour de Test-Health manquante (pas seulement Start-Sleep)' }
  if ($startText -notmatch '\[Console\]::OutputEncoding') { Fail 'start.ps1: [Console]::OutputEncoding (UTF-8) manquant' }
  if ($startText -match 'New-Object Random') { Fail 'start.ps1: RNG non cryptographique (New-Object Random)' }
}

# 5) Audits de dependances (optionnel / reseau)
if ($FailOnAudit) {
  Push-Location $root
  try {
    $audit = npm audit --omit=dev --audit-level=high 2>&1
    if ($LASTEXITCODE -ne 0) { Fail 'npm audit: vulnerabilites high/critical detectees' }
  } finally { Pop-Location }
}

if ($failures.Count -gt 0) {
  foreach ($f in $failures) { Write-Host "FAIL  $f" }
  exit 1
}
Write-Host 'OK  checks PowerShell/secrets/config/package.json/setup/start'
if ($FailOnAudit) { Write-Host 'OK  npm audit (high/critical)' }
exit 0