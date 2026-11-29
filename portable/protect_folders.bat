@echo off
cd /d "%~dp0"
if exist VERSION.txt type VERSION.txt
powershell -NoProfile -ExecutionPolicy Bypass -STA -File "%~dp0protect_folders.ps1"
