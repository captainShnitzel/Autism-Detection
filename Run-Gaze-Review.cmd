@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" goto setup
".venv\Scripts\python.exe" -c "from face_analysis import MODEL_PATH, setup_available; raise SystemExit(0 if setup_available(MODEL_PATH) else 1)" >nul 2>nul
if not errorlevel 1 goto run

:setup
echo Installing the local gaze analysis packages and model.
call "%~dp0Setup-Face-Analysis.cmd" --from-launcher
if errorlevel 1 goto failed

:run
".venv\Scripts\python.exe" app.py
if errorlevel 1 goto failed
exit /b 0

:failed
pause
exit /b 1
