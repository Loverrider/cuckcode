@echo off
title QWEN4-35B-A3B Local Server (CUDA)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-server.ps1" %*
pause
