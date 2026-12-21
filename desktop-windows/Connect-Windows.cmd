@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24+ is required to pair a local Windows folder with Hamrah.
  echo Download Node.js LTS/Current from https://nodejs.org and try again.
  pause
  exit /b 1
)

node -e "process.exit(Number(process.versions.node.split('.')[0])<24?1:0)"
if errorlevel 1 (
  echo Node.js version 24 or newer is required. Please update Node.js from https://nodejs.org
  pause
  exit /b 1
)

set "PROFILE=inobot"
set "SHARE_DIR=%USERPROFILE%\hamrah-share"
set "CFG_FILE=%USERPROFILE%\.config\hamrah-bot\%PROFILE%.json"

if not exist "%SHARE_DIR%" mkdir "%SHARE_DIR%"

if not exist "%CFG_FILE%" (
  echo.
  echo Hamrah Windows Bridge only reads text files inside: %SHARE_DIR%
  echo Open Hamrah ^> Computers ^> Get 5-minute code, and paste it below.
  echo.
  node "%~dp0devices\client.mjs" pair --server https://app.inobot.example --root "%SHARE_DIR%" --profile "%PROFILE%"
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

node "%~dp0devices\client.mjs" start --profile "%PROFILE%"
pause
