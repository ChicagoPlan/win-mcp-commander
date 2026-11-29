@echo off
setlocal
cd /d "%~dp0"
call unblock.bat
if not exist node mkdir node
if not exist node\node.exe (
  echo Downloading node.exe from nodejs.org ...
  powershell -NoProfile -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/latest-v22.x/win-x64/node.exe' -OutFile 'node\node.exe'"
)
if not exist node\node.exe ( echo Setup stopped: node\node.exe is missing. & pause & exit /b 1 )
set COMMANDER_NODE=%~dp0node\node.exe
node\node.exe local_register.mjs install
echo.
pause
