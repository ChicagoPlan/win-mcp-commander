@echo off
rem Start the tray icon at every Windows logon (current user only).
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v Win_MCP_Commander_Tray /t REG_SZ /d "wscript.exe \"%~dp0tray_start.vbs\"" /f
echo Tray icon will start at logon. To undo: tray_autostart_off.bat
pause
