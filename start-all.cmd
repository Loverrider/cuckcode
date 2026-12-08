@echo off
title QWEN4 Local Coding Environment
setlocal
set "TARGET_DIR=%~1"
if "%TARGET_DIR%"=="" set "TARGET_DIR=%CD%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-all.ps1" -Workspace "%TARGET_DIR%"
endlocal
