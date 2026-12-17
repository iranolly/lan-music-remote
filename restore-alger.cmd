@echo off
chcp 65001 >nul
title 恢复 AlgerMusicPlayer 官方原版
cd /d "%~dp0"
echo 正在将 AlgerMusicPlayer 恢复为官方原版 app.asar...
echo 提示：如果 AlgerMusicPlayer 正在运行，请先完全退出后再执行。
echo.
node alger-bridge\install-patch.mjs --restore %*
if errorlevel 1 (
  echo.
  echo 恢复失败。如提示没有写入权限，请右键“以管理员身份运行”此脚本。
  echo 按任意键关闭...
  pause >nul
  exit /b 1
)
echo.
echo 完成！按任意键关闭。
pause >nul
