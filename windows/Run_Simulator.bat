@echo off
title Opel Diag (Simulator)
echo Starting Opel Diag in SIMULATOR mode - no interface needed, fake car.
py opel_diag.py --sim
if errorlevel 1 ( echo. & echo Could not start. Is Python installed from python.org? & pause )
