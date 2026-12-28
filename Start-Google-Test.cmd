@echo off
setlocal
cd /d "%~dp0"
call Start-Clinician.cmd rehearse
exit /b %errorlevel%
