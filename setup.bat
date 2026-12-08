@echo off
chcp 65001 >nul
setlocal EnableExtensions
title cuckCoDe - Setup 1-Click

set "REPO_ROOT=%~dp0"
if "%REPO_ROOT:~-1%"=="\" set "REPO_ROOT=%REPO_ROOT:~0,-1%"

set "FIRSTSETUP=%REPO_ROOT%\FirstSetup\FirstSetup-QWEN4.bat"
if not exist "%FIRSTSETUP%" (
  echo [ERRORE] File mancante: "%FIRSTSETUP%"
  pause
  exit /b 1
)

rem Se l'utente non ha passato -InstallDir, installa direttamente nella cartella clonata
set "HAS_INSTALL_DIR=0"
for %%A in (%*) do (
  if /I "%%~A"=="-InstallDir" set "HAS_INSTALL_DIR=1"
)

if "%HAS_INSTALL_DIR%"=="1" (
  call "%FIRSTSETUP%" %*
) else (
  call "%FIRSTSETUP%" -InstallDir "%REPO_ROOT%" %*
)
exit /b %ERRORLEVEL%
