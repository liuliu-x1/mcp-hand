# mcp-hand watchdog: checks local UI port (from hand.config.json or 8899) every 60s and restarts daemon if down.
$baseDir = $PSScriptRoot
$logDir = Join-Path $baseDir ".hand\logs"
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$log = Join-Path $logDir "watchdog.log"
$cfgPath = Join-Path $baseDir "hand.config.json"
$runCmd = Join-Path $baseDir "mcp-hand-run.cmd"

function Get-UiPort {
  try {
    if (Test-Path $cfgPath) {
      $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($cfg.uiPort) { return [int]$cfg.uiPort }
    }
  } catch {}
  return 8899
}

while ($true) {
  $port = Get-UiPort
  try {
    $tcp = New-Object Net.Sockets.TcpClient
    $ok = $tcp.ConnectAsync('127.0.0.1', $port).Wait(2000) -and $tcp.Connected
    $tcp.Close()
    if (-not $ok) {
      Add-Content $log "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') port $port dead -> restart"
      Start-Process -FilePath $runCmd -WindowStyle Hidden
    }
  } catch {
    Add-Content $log "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') watchdog error: $($_.Exception.Message)"
  }
  Start-Sleep -Seconds 60
}
