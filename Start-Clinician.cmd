@echo off
setlocal
cd /d "%~dp0"
set "PYTHONUTF8=1"
set "REVIEW_PY=.venv-clinician\Scripts\python.exe"
if exist "%REVIEW_PY%" goto packages
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" -m venv .venv-clinician
) else (
  py -3.12 -m venv .venv-clinician
)
if errorlevel 1 goto failed
:packages
"%REVIEW_PY%" -c "import uvicorn,starlette,httpx,jwt,cryptography,imageio_ffmpeg; from clinician.server import service" >nul 2>nul
if not errorlevel 1 goto start
"%REVIEW_PY%" -m pip install --only-binary=:all: -r requirements-clinician.txt
if errorlevel 1 goto failed
:start
"%REVIEW_PY%" -m clinician %*
if errorlevel 1 goto failed
pause
exit /b 0
:failed
echo Could not start the review service. Use 64-bit Python 3.12 and check the message above.
pause
exit /b 1
