@echo off
rem ============================================================
rem  Double-click launcher for the kg web UI.
rem  Keep this file ASCII-only on purpose: cmd.exe reads batch
rem  files with the console codepage, so non-ASCII lines can be
rem  mis-parsed. All Chinese messages come from Node instead.
rem ============================================================
chcp 65001 >nul
title kg - GraphRAG personal knowledge base
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto nonode

echo.
node --disable-warning=ExperimentalWarning bin\kg.mjs web %*
set "CODE=%ERRORLEVEL%"

echo.
if not "%CODE%"=="0" (
  echo   Startup failed with exit code %CODE% - the reason is printed above.
) else (
  echo   Server stopped.
)
echo.
pause
exit /b %CODE%

:nonode
echo.
echo   [Node.js is required]  "node" was not found on this machine.
echo   Install Node.js 22.5 or newer from https://nodejs.org/
echo   then double-click this file again.
echo.
pause
exit /b 1