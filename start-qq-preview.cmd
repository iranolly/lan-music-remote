@echo off
chcp 65001 >nul
title Lan Music Remote - QQ Preview
cd /d "%~dp0"
node server\qq-web-preview.js %*
set "LMR_EXIT=%ERRORLEVEL%"
echo.
echo Press any key to close this window.
pause >nul
exit /b %LMR_EXIT%
