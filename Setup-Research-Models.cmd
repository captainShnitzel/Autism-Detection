@echo off
setlocal
cd /d "%~dp0"
echo Optional infant and gaze models for noncommercial research.
echo See README.md for upstream licenses and download sizes.
set "PY=.venv-research\Scripts\python.exe"
if not exist "%PY%" py -3.12 -m venv .venv-research
if not exist "%PY%" goto python_version
set "INDEX=cpu"
where nvidia-smi >nul 2>nul && set "INDEX=cu128"
if /I "%GAZE_DEVICE%"=="cpu" set "INDEX=cpu"
"%PY%" -m pip install --only-binary=:all: torch==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/%INDEX%
if errorlevel 1 goto failed
"%PY%" -m pip install --only-binary=:all: -r requirements-research.txt
if errorlevel 1 goto failed
"%PY%" setup_scene_models.py %*
if errorlevel 1 goto failed
echo Start Run-Gaze-Review.cmd. The comparison is under Clinician review.
exit /b 0
:python_version
echo Install 64-bit Python 3.12 with the Windows Python launcher.
:failed
echo Model setup did not finish. The standard review still works.
exit /b 1
