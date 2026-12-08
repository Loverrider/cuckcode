@echo off
title QWEN4 CODE - Local Coding Agent
setlocal
set "TARGET_DIR=%~1"
if "%TARGET_DIR%"=="" set "TARGET_DIR=%CD%"
node "%~dp0agent\qwen4-code.mjs" --workspace "%TARGET_DIR%" %2 %3 %4 %5 %6 %7 %8 %9
endlocal
