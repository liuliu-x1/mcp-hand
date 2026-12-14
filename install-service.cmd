@echo off
setlocal
rem mcp-hand service installer (run elevated). Requires mcp-hand-service.exe (WinSW) in the same directory.
cd /d "%~dp0"
if not exist ".hand\logs" mkdir ".hand\logs"
set "LOG=.hand\logs\install-service.log"
echo [%date% %time%] install start > "%LOG%"

if not exist "mcp-hand-service.exe" (
  echo [error] mcp-hand-service.exe (WinSW) not found in %~dp0 >> "%LOG%"
  echo [error] Please place WinSW as mcp-hand-service.exe in %~dp0 first.
  exit /b 1
)

rem 1. kill watchdog powershell instances
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object {$_.CommandLine -match 'watchdog.ps1'} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >> "%LOG%" 2>&1

rem 2. install service (LocalSystem, auto start, WinSW restarts node on failure)
mcp-hand-service.exe install >> "%LOG%" 2>&1

rem 3. SCM-level failure recovery (restart every 10s/30s/60s, reset after 1 day)
sc failure mcp-hand reset= 86400 actions= restart/10000/restart/30000/restart/60000 >> "%LOG%" 2>&1
sc config mcp-hand start= delayed-auto >> "%LOG%" 2>&1

rem 4. start service
sc start mcp-hand >> "%LOG%" 2>&1

echo [%date% %time%] install done >> "%LOG%"
exit /b 0
