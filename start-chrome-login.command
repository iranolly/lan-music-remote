#!/bin/sh
# macOS 重新登录入口：复用同一专用 Chrome 配置目录，以普通可见窗口打开两站官网登录页，方便扫码。
cd "$(dirname "$0")" || exit 1
./start.sh --login
status=$?
if [ "$status" -ne 0 ] && [ "$status" -ne 130 ] && [ "$status" -ne 143 ] && [ -t 0 ]; then
  printf '\n启动失败（退出码 %s），按回车键关闭窗口。\n' "$status"
  read -r _
fi
exit "$status"
