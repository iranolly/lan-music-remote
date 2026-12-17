#!/bin/sh
# macOS 启动脚本；Windows 用 start.cmd。
cd "$(dirname "$0")" || exit 1

# Finder 双击时 PATH 通常不含 Homebrew 等常见安装位置；只在直接找不到 Node 或现有版本过低时补充候选路径，不改系统配置。
find_node() {
  if [ "${LMR_DISABLE_NODE_FALLBACK:-}" = "1" ]; then
    return 1
  fi
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}
node_major() {
  "$1" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null | tr -dc '0-9'
}
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -n "$NODE_BIN" ]; then
  NODE_MAJOR="$(node_major "$NODE_BIN")"
else
  NODE_MAJOR=""
fi
if [ -z "$NODE_BIN" ] || [ "${NODE_MAJOR:-0}" -lt 18 ] 2>/dev/null; then
  if CANDIDATE="$(find_node)"; then
    CANDIDATE_MAJOR="$(node_major "$CANDIDATE")"
    if [ -n "$CANDIDATE_MAJOR" ] && [ "$CANDIDATE_MAJOR" -ge 18 ]; then
      NODE_BIN="$CANDIDATE"
      NODE_MAJOR="$CANDIDATE_MAJOR"
    fi
  fi
fi
if [ -z "$NODE_BIN" ]; then
  printf '%s\n' '未找到 Node.js（需要 18 或更新版本）。请先安装 Node.js（https://nodejs.org/ 或 Homebrew），再重新运行。' >&2
  exit 1
fi
if [ -z "$NODE_MAJOR" ] || [ "$NODE_MAJOR" -lt 18 ]; then
  printf 'Node.js 版本过低（当前 %s，需要 18 或更新版本）。请升级后重新运行。\n' "$("$NODE_BIN" -v 2>/dev/null || printf '未知')" >&2
  exit 1
fi

if [ "${1:-}" = "--login" ]; then
  exec "$NODE_BIN" server/chrome-login.js
fi
exec "$NODE_BIN" server/chrome-service.js
