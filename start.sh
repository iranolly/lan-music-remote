#!/bin/sh
# macOS / Linux 启动脚本；Windows 用 start.cmd。
cd "$(dirname "$0")" || exit 1
exec node server/index.js
