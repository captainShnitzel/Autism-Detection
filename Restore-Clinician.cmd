@echo off
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
if exist ".venv-clinician\Scripts\python.exe" (
  ".venv-clinician\Scripts\python.exe" -m clinician.recovery %*
) else (
  py -3.12 -m clinician.recovery %*
)
if errorlevel 1 goto failed
pause
exit /b 0
:failed
echo No changes made to the live database. See RECOVERY.md.
pause
exit /b 1
