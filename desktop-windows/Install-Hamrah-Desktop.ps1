$ErrorActionPreference = 'Stop'
$AppUrl = 'https://app.inobot.example'
$InstallDir = Join-Path $env:LOCALAPPDATA 'Hamrah'
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Copy-Item -Force (Join-Path $SourceDir 'Hamrah.cmd') (Join-Path $InstallDir 'Hamrah.cmd')
if (Test-Path (Join-Path $SourceDir 'hamrah.ico')) {
  Copy-Item -Force (Join-Path $SourceDir 'hamrah.ico') (Join-Path $InstallDir 'hamrah.ico')
}

$Candidates = @(
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
  "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
  "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$Browser = $Candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

$WshShell = New-Object -ComObject WScript.Shell
$Targets = @(
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Hamrah.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Hamrah.lnk')
)

foreach ($LinkPath in $Targets) {
  $Shortcut = $WshShell.CreateShortcut($LinkPath)
  if ($Browser) {
    $Shortcut.TargetPath = $Browser
    $Shortcut.Arguments = "--app=$AppUrl"
  } else {
    $Shortcut.TargetPath = Join-Path $InstallDir 'Hamrah.cmd'
  }
  $Shortcut.WorkingDirectory = $InstallDir
  $Shortcut.Description = 'Hamrah Personal AI Computer'
  $IconFile = Join-Path $InstallDir 'hamrah.ico'
  if (Test-Path $IconFile) {
    $Shortcut.IconLocation = "$IconFile,0"
  }
  $Shortcut.Save()
}

Start-Process (Join-Path $InstallDir 'Hamrah.cmd')
