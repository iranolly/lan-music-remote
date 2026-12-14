#!/bin/sh
# macOS 双击启动：会在终端里运行服务；关闭终端即停止。
cd "$(dirname "$0")" || exit 1
exec ./start.sh
