@echo off
rem Removes the "downloaded from the internet" mark from every file in this folder.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-ChildItem -LiteralPath '%~dp0' -Recurse -File | Unblock-File" >nul 2>&1
exit /b 0
