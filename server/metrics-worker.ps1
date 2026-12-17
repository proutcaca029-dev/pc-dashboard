# Worker metriques persistant : emet une ligne JSON par mesure (~1/s) sur stdout.
# Utilise les compteurs de performance .NET (quelques ms par mesure) au lieu de
# requetes CIM qui prenaient plusieurs secondes a chaque appel.
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Diagnostics

$cat = New-Object System.Diagnostics.PerformanceCounterCategory 'Processor'
$counters = @()
foreach ($inst in $cat.GetInstanceNames() | Where-Object { $_ -ne '_Total' }) {
  $c = New-Object System.Diagnostics.PerformanceCounter 'Processor', '% Processor Time', $inst
  [void]$c.NextValue()
  $counters += $c
}
$total = New-Object System.Diagnostics.PerformanceCounter 'Processor', '% Processor Time', '_Total'
[void]$total.NextValue()
$memC = New-Object System.Diagnostics.PerformanceCounter 'Memory', 'Available MBytes'
[void]$memC.NextValue()
$netCat = New-Object System.Diagnostics.PerformanceCounterCategory 'Network Interface'
$netCounters = @()
foreach ($inst in $netCat.GetInstanceNames()) {
  $rx = New-Object System.Diagnostics.PerformanceCounter 'Network Interface', 'Bytes Received/sec', $inst
  $tx = New-Object System.Diagnostics.PerformanceCounter 'Network Interface', 'Bytes Sent/sec', $inst
  [void]$rx.NextValue(); [void]$tx.NextValue()
  $netCounters += [pscustomobject]@{ name = $inst; rx = $rx; tx = $tx }
}

while ($true) {
  try {
    $perCore = @($counters | ForEach-Object { [math]::Round([Math]::Min(100, [Math]::Max(0, $_.NextValue())), 1) })
    $totVal = [math]::Round([Math]::Min(100, [Math]::Max(0, $total.NextValue())), 1)
    $availMB = $memC.NextValue()
    $net = @($netCounters | ForEach-Object {
      [pscustomobject]@{ name = $_.name; rx = [math]::Round($_.rx.NextValue()); tx = [math]::Round($_.tx.NextValue()) }
    })
    $out = [pscustomobject]@{
      ts      = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      cpu     = $totVal
      perCore = $perCore
      availMB = $availMB
      net     = $net
    }
    [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 4))
    [Console]::Out.Flush()
  } catch {
    [Console]::Error.WriteLine("metrics-worker: $($_.Exception.Message)")
  }
  Start-Sleep -Milliseconds 900
}
