@echo off
setlocal
powershell.exe -NoProfile -Command "try { Invoke-RestMethod http://127.0.0.1:8088/api/status -TimeoutSec 1 | Out-Null } catch { Start-Process node -WorkingDirectory '%~dp0web-portal' -ArgumentList 'server.mjs' -WindowStyle Hidden; Start-Sleep -Seconds 1 }; Start-Process 'http://127.0.0.1:8088'"
endlocal
