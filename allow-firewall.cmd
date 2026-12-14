@echo off
chcp 65001 >nul
rem 只给本目录的程序开 8787 端口入站，且只在专用网络生效；不改其它任何设置。
net session >nul 2>&1
if errorlevel 1 (
  echo 请右键“以管理员身份运行”。
  pause & exit /b 1
)
set RULE=LAN Music Remote 8787
netsh advfirewall firewall delete rule name="%RULE%" >nul 2>&1
netsh advfirewall firewall add rule name="%RULE%" dir=in action=allow protocol=TCP localport=8787 profile=private
echo 已添加规则（仅专用网络、仅 8787）。如果手机还是连不上，请把当前 Wi-Fi 设为“专用网络”。
pause
