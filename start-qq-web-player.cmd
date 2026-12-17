@echo off
chcp 65001 >nul
title QQ Music Dedicated Player
cd /d "%~dp0"
if "%QQ_WEB_PROFILE_DIR%"=="" (
  set /p QQ_WEB_PROFILE_DIR=Profile directory:
)
if "%QQ_WEB_PROFILE_DIR%"=="" (
  echo No profile directory provided. Press any key to close.
  pause >nul
  exit /b 1
)
node server\qq-web-visible-player.js --profile "%QQ_WEB_PROFILE_DIR%" %*
set "LMR_EXIT=%ERRORLEVEL%"
echo.
echo Player exited. Press any key to close this window.
pause >nul
exit /b %LMR_EXIT%
