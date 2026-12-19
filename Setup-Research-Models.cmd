@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"
echo Optional infant and gaze models for noncommercial research.
echo See README.md for upstream licenses and download sizes.
set "PY=.venv-research\Scripts\python.exe"
set "CHECK=import sys, sysconfig; ok = sys.version_info[:2] == (3, 12) and sysconfig.get_platform() == 'win-amd64'"
set "CHECK_ENV=%CHECK%; sys.exit(not (ok and sys.prefix != sys.base_prefix))"
if not exist "%PY%" goto locate
"%PY%" -I -c "%CHECK_ENV%" >nul 2>&1
if "%errorlevel%"=="0" goto packages

:locate
echo Checking for Python 3.12 x64...
call :find_python
if defined RUNTIME goto create

echo Installing Python 3.12 x64 for the current user...
where pymanager.exe >nul 2>&1
if not errorlevel 1 goto manager
where py.exe >nul 2>&1
if errorlevel 1 goto winget
py install 3.12
if not "%errorlevel%"=="0" goto winget
goto installed

:manager
pymanager install 3.12
if not "%errorlevel%"=="0" goto winget
rem A legacy py.exe can shadow the install manager.
call :probe pymanager exec -V:3.12
if defined RUNTIME goto create
goto installed

:winget
where winget.exe >nul 2>&1
if errorlevel 1 goto python_version
winget install --id Python.Python.3.12 --exact --source winget --scope user --architecture x64 --silent --no-upgrade
if not "%errorlevel%"=="0" goto python_version

:installed
call :find_python
if not defined RUNTIME goto python_version

:create
rem Reinstalling a missing base interpreter can restore an existing venv.
if exist "%PY%" goto verify
echo Creating .venv-research with Python 3.12 x64...
%RUNTIME% -I -m venv .venv-research
if not "%errorlevel%"=="0" goto failed

:verify
"%PY%" -I -c "%CHECK_ENV%"
if not "%errorlevel%"=="0" goto bad_env

:packages
echo Research environment verified. Installing packages...
set "INDEX=cpu"
where nvidia-smi >nul 2>nul && set "INDEX=cu128"
if /I "%GAZE_DEVICE%"=="cpu" set "INDEX=cpu"
"%PY%" -m pip install --only-binary=:all: torch==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/%INDEX%
if errorlevel 1 goto failed
set "REQ=requirements-research.txt"
set "OTHER=onnxruntime-gpu"
if /I "%INDEX%"=="cu128" if not "%GAZE_ORT_CUDA%"=="0" (
    set "REQ=requirements-research-gpu.txt"
    set "OTHER=onnxruntime"
)
rem The two wheels share one import directory. Repair a mixed installation.
"%PY%" -m pip show %OTHER% >nul 2>nul
if not errorlevel 1 (
    "%PY%" -m pip uninstall -y onnxruntime onnxruntime-gpu
    if errorlevel 1 goto failed
)
"%PY%" -m pip install --only-binary=:all: -r "%REQ%"
if errorlevel 1 goto failed
"%PY%" -c "import torch, onnxruntime as ort; print('Available ONNX providers', ort.get_available_providers())"
if errorlevel 1 goto failed
"%PY%" setup_scene_models.py %*
if errorlevel 1 goto failed
echo Start Run-Gaze-Review.cmd. The comparison is under Clinician review.
exit /b 0

:find_python
set "RUNTIME="
call :probe py -3.12
if defined RUNTIME exit /b 0
rem WinGet may have just installed Python without refreshing this shell's PATH.
if exist "%LocalAppData%\Programs\Python\Python312\python.exe" call :probe "%LocalAppData%\Programs\Python\Python312\python.exe"
if exist "%ProgramFiles%\Python312\python.exe" call :probe "%ProgramFiles%\Python312\python.exe"
if exist ".venv\Scripts\python.exe" call :probe ".venv\Scripts\python.exe"
if not defined RUNTIME call :probe python
exit /b 0

:probe
if defined RUNTIME exit /b 0
%* -I -c "%CHECK%; sys.exit(not ok)" >nul 2>&1
if "%errorlevel%"=="0" set RUNTIME=%*
exit /b 0

:bad_env
echo The existing .venv-research does not run Python 3.12 x64.
echo Rename .venv-research and run this installer again. Leave .venv in place.
goto failed
:python_version
echo Automatic installation of Python 3.12 x64 did not finish.
echo Check your connection, run "py install 3.12" and retry Setup-Research-Models.cmd.
:failed
echo Model setup did not finish. The standard review still works.
exit /b 1
