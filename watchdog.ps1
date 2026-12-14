# mcp-hand watchdog: port 8899 down -> restart daemon. Loop every 60s.
# Kill this process to stop watching (or reboot - not persistent across reboot).
$log = "$env:USERPROFILE\mcp-tools\mcp-hand\.hand\logs\watchdog.log"
while ($true) {
  try {
    $tcp = New-Object Net.Sockets.TcpClient
    $ok = $tcp.ConnectAsync('127.0.0.1', 8899).Wait(2000) -and $tcp.Connected
    $tcp.Close()
    if (-not $ok) {
      Add-Content $log "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') port 8899 dead -> restart"
      Start-Process -FilePath "$env:USERPROFILE\mcp-tools\mcp-hand\mcp-hand-run.cmd" -WindowStyle Hidden
    }
  } catch {
    Add-Content $log "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') watchdog error: $($_.Exception.Message)"
  }
  Start-Sleep -Seconds 60
}
