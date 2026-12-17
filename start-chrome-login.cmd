@echo off
chcp 65001 >nul
title Lan Music Remote Chrome Login
cd /d "%~dp0"
node server\chrome-login.js %*
set "LMR_EXIT=%ERRORLEVEL%"
pause >nul
exit /b %LMR_EXIT%
