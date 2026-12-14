@echo off
cd /d "C:\Users\Yunpeng.Cao1\mcp-tools\mcp-hand"
if not exist ".hand\logs" mkdir ".hand\logs"
for %%A in (".hand\logs\daemon.out.log") do if %%~zA GTR 5242880 move /y ".hand\logs\daemon.out.log" ".hand\logs\daemon.out.bak" >nul 2>&1
"C:\Program Files\nodejs\node.exe" client\daemon.mjs >> ".hand\logs\daemon.out.log" 2>&1
