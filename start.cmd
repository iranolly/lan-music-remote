@echo off
chcp 65001 >nul
title Lan Music Remote
cd /d "%~dp0"
node server\chrome-service.js
set "LMR_EXIT=%ERRORLEVEL%"
echo.
echo Service stopped. Press any key to close this window.
pause >nul
exit /b %LMR_EXIT%
