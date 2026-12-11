@echo off
rem ACR Route Planner - Windows launcher. Double-click to start.
setlocal
cd /d "%~dp0"
title ACR Route Planner

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Node.js is not installed. The planner needs it to run.
  echo  Opening the download page: install the "LTS" version, then double-click
  echo  Start Planner again.
  echo.
  start "" "https://nodejs.org/en/download"
  pause
  exit /b 1
)

for /f %%v in ('node -p "process.versions.node.split('.')[0]"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 18 (
  echo.
  echo  Your Node.js is too old ^(version %NODE_MAJOR%^). The planner needs 18 or newer.
  echo  Install the current "LTS" version, then double-click Start Planner again.
  echo.
  start "" "https://nodejs.org/en/download"
  pause
  exit /b 1
)

if not exist "node_modules\express\" (
  echo First run: installing what the planner needs. This takes a minute...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo  The install failed. Check your internet connection and try again.
    pause
    exit /b 1
  )
)

set ACR_OPEN_BROWSER=1
node server.js
echo.
echo The planner has stopped.
pause
