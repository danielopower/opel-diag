@echo off
title Opel Diag
echo Starting Opel Diag... In the app, tap "Try demo" to explore without the interface.
py opel_diag.py
if errorlevel 1 ( echo. & echo Could not start. Is Python installed from python.org? & pause )
