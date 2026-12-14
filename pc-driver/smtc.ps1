param([string]$action = 'status', [string]$appFilter = '*QQMusic*', [double]$position = 0)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  function Await($op, $type) {
    $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result
  }
  [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime] | Out-Null
  $mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  if ($action -eq 'sessions') {
    $mgr.GetSessions() | ForEach-Object {
      $pr = Await ($_.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
      [ordered]@{ id = $_.SourceAppUserModelId; title = [string]$pr.Title; artist = [string]$pr.Artist; status = [string]$_.GetPlaybackInfo().PlaybackStatus } | ConvertTo-Json -Compress
    }
    exit 0
  }
  $s = $mgr.GetSessions() | Where-Object { $_.SourceAppUserModelId -like $appFilter } | Select-Object -First 1
  if (-not $s) {
    '{"ok":false,"error":"no matching SMTC session","status":"None","title":"","artist":""}'
    exit 0
  }
  $ok = $null
  switch ($action) {
    'play'   { $ok = Await ($s.TryPlayAsync()) ([bool]) }
    'pause'  { $ok = Await ($s.TryPauseAsync()) ([bool]) }
    'toggle' { $ok = Await ($s.TryTogglePlayPauseAsync()) ([bool]) }
    'next'   { $ok = Await ($s.TrySkipNextAsync()) ([bool]) }
    'prev'   { $ok = Await ($s.TrySkipPreviousAsync()) ([bool]) }
    'seek'   {
      $tl0 = $s.GetTimelineProperties()
      $req = $tl0.StartTime.Ticks + [long]($position * 10000000)
      if ($req -lt $tl0.MinSeekTime.Ticks) { $req = $tl0.MinSeekTime.Ticks }
      if ($req -gt $tl0.MaxSeekTime.Ticks) { $req = $tl0.MaxSeekTime.Ticks }
      $ok = Await ($s.TryChangePlaybackPositionAsync($req)) ([bool])
    }
  }
  if ($action -ne 'status') { Start-Sleep -Milliseconds 600 }
  $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  $info = $s.GetPlaybackInfo()
  $tl = $s.GetTimelineProperties()
  $startSec = $tl.StartTime.TotalSeconds
  $durSec = ($tl.EndTime - $tl.StartTime).TotalSeconds
  $posSec = $tl.Position.TotalSeconds - $startSec
  if ($posSec -lt 0) { $posSec = 0 }
  if ($durSec -lt 0) { $durSec = 0 }
  $canSeek = ($tl.MaxSeekTime - $tl.MinSeekTime).TotalSeconds -gt 1
  $o = [ordered]@{
    ok = $true
    action = $action
    actionOk = $ok
    title = [string]$props.Title
    artist = [string]$props.Artist
    status = [string]$info.PlaybackStatus
    repeat = [string]$info.AutoRepeatMode
    shuffle = [string]$info.IsShuffleActive
    position = [math]::Round($posSec, 1)
    duration = [math]::Round($durSec, 1)
    seekable = $canSeek
  }
  ($o | ConvertTo-Json -Compress -Depth 3)
} catch {
  $m = $_.Exception.Message -replace '\\', '/' -replace '"', "'"
  '{"ok":false,"error":"no matching SMTC session","status":"None","title":"","artist":""}'
}
