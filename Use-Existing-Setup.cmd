@echo off
setlocal
rem Run from the previous project directory or pass its full path.
set "SOURCE=%CD%"
if not "%~1"=="" set "SOURCE=%~f1"
if not exist "%SOURCE%\Run-Gaze-Review.cmd" goto missing
if not exist "%SOURCE%\.venv\Scripts\python.exe" goto missing
if not exist "%SOURCE%\models\face_landmarker.task" goto missing
cd /d "%~dp0" || exit /b 1
if /i "%CD%"=="%SOURCE%" goto missing
"%SOURCE%\.venv\Scripts\python.exe" -B -c "from face_analysis import MODEL_PATH, setup_available; import os; from pathlib import Path; raise SystemExit(0 if setup_available(Path(os.environ['SOURCE'])/'models'/MODEL_PATH.name) else 1)"
if errorlevel 1 goto missing
for %%D in (models .venv .venv-research .venv-clinician) do (
  if exist "%SOURCE%\%%D\" if not exist "%%D" (
    mklink /J "%%D" "%SOURCE%\%%D" || goto failed
  )
)
echo Existing environments and models are linked. The old directory must remain available.
echo Launching this copy of Gaze Review.
call "%~dp0Run-Gaze-Review.cmd"
exit /b %ERRORLEVEL%
:missing
echo Start this helper from a separate working Gaze Review project with compatible models.
echo Alternatively, run Run-Gaze-Review.cmd from the new project for a separate setup.
exit /b 1
:failed
echo Could not create a directory junction. Existing files were left alone.
exit /b 1
