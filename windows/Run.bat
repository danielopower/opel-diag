@echo off
title Opel Diag
echo Starting Opel Diag... (close this window to stop the app)
py opel_diag.py
if errorlevel 1 ( echo. & echo Could not start. Is Python installed from python.org? & pause )
