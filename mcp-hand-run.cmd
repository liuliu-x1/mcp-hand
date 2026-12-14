@echo off
setlocal
cd /d "%~dp0"
if not exist ".hand\logs" mkdir ".hand\logs"
for %%A in (".hand\logs\daemon.out.log") do if %%~zA GTR 5242880 move /y ".hand\logs\daemon.out.log" ".hand\logs\daemon.out.bak" >nul 2>&1

set "NODE_EXE="
where node >nul 2>&1 && set "NODE_EXE=node"
if not defined NODE_EXE if exist "%~dp0.runtime\node\node.exe" set "NODE_EXE=%~dp0.runtime\node\node.exe"
if not defined NODE_EXE if exist "C:\Program Files\nodejs\node.exe" set "NODE_EXE=C:\Program Files\nodejs\node.exe"
if not defined NODE_EXE (
  echo [mcp-hand] node.exe not found >> ".hand\logs\daemon.out.log"
  exit /b 1
)

"%NODE_EXE%" client\daemon.mjs >> ".hand\logs\daemon.out.log" 2>&1
