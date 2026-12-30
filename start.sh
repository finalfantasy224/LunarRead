#!/usr/bin/env bash
# 月读 LunarRead · macOS / Linux 启动脚本
set -e
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "未找到 Node.js，请先安装 Node.js 22.5 或更高版本：https://nodejs.org/"
  exit 1
fi

NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Node.js 版本过低（当前 $(node -v)），需要 22.5+"
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "首次启动，安装依赖…"
  npm install --no-audit --no-fund
fi

PORT="${PORT:-7788}"
URL="http://127.0.0.1:${PORT}"
echo "月读正在启动：${URL}（Ctrl+C 停止）"

( sleep 1.6; command -v open >/dev/null 2>&1 && open "$URL" || command -v xdg-open >/dev/null 2>&1 && xdg-open "$URL" >/dev/null 2>&1 || true ) &

exec node server/main.js
