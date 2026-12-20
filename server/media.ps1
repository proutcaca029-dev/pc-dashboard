param(
  [Parameter(Mandatory = $true)][ValidateSet('playpause', 'pause', 'next', 'prev', 'volup', 'voldown', 'mute', 'get')][string]$Action
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'

Add-Type -AssemblyName System.Runtime.WindowsRuntime

function Await-Op($op, $resultType) {
  $ext = [System.WindowsRuntimeSystemExtensions]
  foreach ($m in $ext.GetMethods()) {
    if ($m.Name -eq 'AsTask' -and $m.IsGenericMethodDefinition -and $m.GetParameters().Count -eq 1) {
      try { return $m.MakeGenericMethod($resultType).Invoke($null, @($op)).GetAwaiter().GetResult() } catch {}
    }
  }
  throw 'AsTask KO'
}

function Get-Session {
  $mgrType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
  $mgr = Await-Op ($mgrType::RequestAsync()) $mgrType
  $cur = $mgr.GetCurrentSession()
  if (-not $cur) { return $null }
  return $cur
}

function Get-PlaybackInfo {
  $s = Get-Session
  if (-not $s) { return @{} }
  $pi = $s.GetPlaybackInfo()
  return @{
    status = [string]$pi.PlaybackStatus
    controls = @{
      play = $pi.Controls.IsPlayEnabled
      pause = $pi.Controls.IsPauseEnabled
      next = $pi.Controls.IsNextEnabled
      prev = $pi.Controls.IsPreviousEnabled
    }
  }
}

function Get-MediaData {
  $s = Get-Session
  if (-not $s) { return $null }
  $pi = $s.GetPlaybackInfo()
  $info = @{
    status = [string]$pi.PlaybackStatus
    controls = @{
      play = $pi.Controls.IsPlayEnabled
      pause = $pi.Controls.IsPauseEnabled
      next = $pi.Controls.IsNextEnabled
      prev = $pi.Controls.IsPreviousEnabled
    }
  }
  try {
    $propsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]
    $props = Await-Op ($s.TryGetMediaPropertiesAsync()) $propsType
    $info.title = $props.Title
    $info.artist = $props.Artist
    $info.album = $props.AlbumTitle
    if ($props.Thumbnail) {
      $stType = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime]
      $st = Await-Op ($props.Thumbnail.OpenReadAsync()) $stType
      try {
        $net = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($st)
        $ms = New-Object System.IO.MemoryStream
        try {
          $net.CopyTo($ms)
          $ct = [string]$st.ContentType
          if ($ms.Length -gt 0 -and $ms.Length -lt 1000000 -and $ct -match '^image/(png|jpeg|gif|webp)$') {
            $info.thumbnail = 'data:' + $ct + ';base64,' + [Convert]::ToBase64String($ms.ToArray())
          }
        } finally {
          if ($ms) { $ms.Dispose() }
          if ($net) { $net.Dispose() }
        }
      } finally {
        if ($st -and $st.Dispose) { try { $st.Dispose() } catch {} }
      }
    }
  } catch {
    # Pochette indisponible : on renvoie quand meme l'etat de lecture.
  }
  return $info
}

try {
  switch ($Action) {
    'get' {
      $data = Get-MediaData
      if (-not $data) { @{ ok=$false; error='no_session' } | ConvertTo-Json -Compress; exit 0 }
      @{ ok=$true } + $data | ConvertTo-Json -Compress
    }
    'playpause' {
      $s = Get-Session
      if (-not $s) { @{ ok=$false; error='no_session' } | ConvertTo-Json -Compress; exit 0 }
      $pi = $s.GetPlaybackInfo()
      if ($pi.Controls.IsPlayEnabled) { $s.TryPlayAsync() | Out-Null }
      elseif ($pi.Controls.IsPauseEnabled) { $s.TryPauseAsync() | Out-Null }
      else { @{ ok=$false; error='no_control' } | ConvertTo-Json -Compress; exit 0 }
      Start-Sleep -Milliseconds 700
      Get-MediaData | ConvertTo-Json -Compress
    }
    'pause' {
      $s = Get-Session
      if (-not $s) { @{ ok=$false; error='no_session' } | ConvertTo-Json -Compress; exit 0 }
      $pi = $s.GetPlaybackInfo()
      if (-not $pi.Controls.IsPauseEnabled) { @{ ok=$false; error='no_control' } | ConvertTo-Json -Compress; exit 0 }
      $s.TryPauseAsync() | Out-Null
      Start-Sleep -Milliseconds 700
      Get-MediaData | ConvertTo-Json -Compress
    }
    'next' {
      $s = Get-Session
      if (-not $s -or -not $s.GetPlaybackInfo().Controls.IsNextEnabled) { @{ ok=$false; error='no_session_or_control' } | ConvertTo-Json -Compress; exit 0 }
      $s.TrySkipNextAsync() | Out-Null
      Start-Sleep -Milliseconds 700
      Get-MediaData | ConvertTo-Json -Compress
    }
    'prev' {
      $s = Get-Session
      if (-not $s -or -not $s.GetPlaybackInfo().Controls.IsPreviousEnabled) { @{ ok=$false; error='no_session_or_control' } | ConvertTo-Json -Compress; exit 0 }
      $s.TrySkipPreviousAsync() | Out-Null
      Start-Sleep -Milliseconds 700
      Get-MediaData | ConvertTo-Json -Compress
    }
    'volup' {
      $cur = (& "$PSScriptRoot\volume.ps1" -Action get | ConvertFrom-Json)
      $next = [Math]::Max(0, [Math]::Min(100, ([int]$cur.volume) + 5))
      & "$PSScriptRoot\volume.ps1" -Action set -Value $next
    }
    'voldown' {
      $cur = (& "$PSScriptRoot\volume.ps1" -Action get | ConvertFrom-Json)
      $next = [Math]::Max(0, [Math]::Min(100, ([int]$cur.volume) - 5))
      & "$PSScriptRoot\volume.ps1" -Action set -Value $next
    }
    'mute' { & "$PSScriptRoot\volume.ps1" -Action toggle-mute }
  }
} catch {
  @{ ok=$false; error=$_.Exception.Message } | ConvertTo-Json -Compress
  exit 1
}