@echo off
rem Installs the latest signed core update (no reinstall needed). The update is verified first and
rem is rolled back automatically if it does not start cleanly.
rem   update.bat              install the latest release
rem   update.bat --check      only check whether a newer release exists
rem   update.bat --from DIR   offline update from a folder
rem   update.bat --rollback   go back to the previous core version
rem   update.bat --status     show versions
cd /d "%~dp0"
if not exist node\node.exe ( echo node\node.exe is missing. Run local_install.bat first. & pause & exit /b 1 )
node\node.exe updater.mjs %*
pause
