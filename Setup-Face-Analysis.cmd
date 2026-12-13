@echo off
setlocal
cd /d "%~dp0"

if exist ".venv\Scripts\python.exe" goto install
where py.exe >nul 2>nul
if errorlevel 1 goto create_with_python
py -3.14 --version >nul 2>nul
if errorlevel 1 goto launcher_default
py -3.14 -m venv .venv
goto check_env

:launcher_default
py -3 -m venv .venv
goto check_env

:create_with_python
python -m venv .venv

:check_env
if errorlevel 1 goto failed

:install
".venv\Scripts\python.exe" -c "import struct, sys; raise SystemExit(0 if (3, 12) <= sys.version_info[:2] <= (3, 14) and struct.calcsize('P') == 8 else 1)"
if errorlevel 1 goto python_version
".venv\Scripts\python.exe" -m pip install --only-binary=:all: -r requirements-face.txt
if errorlevel 1 goto failed
".venv\Scripts\python.exe" face_analysis.py
if errorlevel 1 goto failed
if /i "%~1"=="--from-launcher" exit /b 0
echo Start Gaze Review with Run-Gaze-Review.cmd.
pause
exit /b 0

:python_version
echo Gaze Review requires 64-bit Python 3.12 through 3.14.
echo If this folder already has a virtual environment for a different Python, use a fresh extraction.
:failed
echo Gaze analysis setup could not finish. See the error above.
if /i "%~1"=="--from-launcher" exit /b 1
pause
exit /b 1
