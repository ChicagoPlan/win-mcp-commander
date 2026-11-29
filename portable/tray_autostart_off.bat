@echo off
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v Win_MCP_Commander_Tray /f
pause
