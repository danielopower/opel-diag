@echo off
title Build OpelDiag.exe
echo ============================================
echo   Building OpelDiag.exe
echo ============================================
echo.
echo Installing the build tool (PyInstaller)...
py -m pip install --upgrade pip >nul 2>&1
py -m pip install --upgrade pyinstaller
if errorlevel 1 (
  echo.
  echo Could not install PyInstaller. Make sure Python is installed from python.org.
  pause & exit /b 1
)
echo.
echo Building... this takes a minute.
py -m PyInstaller --onefile --noconsole --name OpelDiag --icon app_icon.ico --add-data "web;web" opel_diag.py
if errorlevel 1 (
  echo.
  echo Build failed. This often means your Python is too new for PyInstaller.
  echo You can still run the app with Run.bat instead.
  pause & exit /b 1
)
echo.
echo ============================================
echo   Done!  Your app is:  dist\OpelDiag.exe
echo   Double-click it to run. You can move it anywhere.
echo ============================================
pause
