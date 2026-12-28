@echo off
setlocal
cd /d "%~dp0"
call Start-Clinician.cmd practice
exit /b %errorlevel%
