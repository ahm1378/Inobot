@echo off
setlocal
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-Hamrah-Desktop.ps1"
if errorlevel 1 (
  echo.
  echo Installation encountered an error. You can still launch Hamrah directly via Hamrah.cmd.
  pause
  exit /b 1
)
echo.
echo Hamrah Desktop shortcut installed on your Desktop and Start Menu.
timeout /t 4 >nul
exit /b 0
