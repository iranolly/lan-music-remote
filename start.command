#!/bin/sh
# macOS 双击启动：会在终端里运行服务；关闭终端即停止并清理本项目专用窗口。
cd "$(dirname "$0")" || exit 1
./start.sh
status=$?
if [ "$status" -ne 0 ] && [ "$status" -ne 130 ] && [ "$status" -ne 143 ] && [ -t 0 ]; then
  printf '\n启动失败（退出码 %s），按回车键关闭窗口。\n' "$status"
  read -r _
fi
exit "$status"
