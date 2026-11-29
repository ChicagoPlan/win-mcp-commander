@echo off
cd /d "%~dp0"
if exist VERSION.txt type VERSION.txt
node\node.exe local_register.mjs uninstall
pause
