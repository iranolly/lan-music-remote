@echo off
chcp 65001 >nul
title 局域网音乐遥控
cd /d "%~dp0"
echo 正在启动音乐遥控服务...
echo 提示：电脑和手机要连同一个 Wi-Fi；第一次 Windows 可能弹防火墙询问，请选择“允许访问（专用网络）”。
echo.
node server\index.js
echo.
echo 服务已停止。按任意键关闭。
pause >nul
