#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$APP_DIR"

if [[ -f .env ]]; then
  set -a
  source .env
  set +a
fi

API_PORT="${API_PORT:-${PORT:-3002}}"
FRONTEND_PORT="${FRONTEND_PORT:-5174}"
FRONTEND_HOST="${FRONTEND_HOST:-127.0.0.1}"
LOG_DIR="${LOG_DIR:-$APP_DIR/runtime/logs}"
API_LOG="$LOG_DIR/api.log"
FRONTEND_LOG="$LOG_DIR/frontend.log"

mkdir -p "$LOG_DIR"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "缺少命令：$1，请先安装或把它加入 PATH。" >&2
    exit 1
  fi
}

require_free_port() {
  local port="$1"
  if ! command -v lsof >/dev/null 2>&1; then
    return
  fi

  local pids
  pids="$(lsof -tiTCP:"$port" -sTCP:LISTEN || true)"
  if [[ -z "$pids" ]]; then
    return
  fi
  echo "端口 ${port} 已被进程占用：${pids//$'\n'/ }" >&2
  exit 1
}

stop_pid() {
  local pid="${1:-}"
  if [[ -n "$pid" ]] && kill -0 "$pid" >/dev/null 2>&1; then
    kill "$pid" >/dev/null 2>&1 || true
    wait "$pid" >/dev/null 2>&1 || true
  fi
}

cleanup() {
  echo
  echo "正在停止前端和后端..."
  stop_pid "${FRONTEND_PID:-}"
  stop_pid "${API_PID:-}"
}

trap cleanup EXIT INT TERM

require_cmd node
require_cmd npm

if [[ ! -d node_modules ]]; then
  echo "缺少 node_modules，请先运行 npm ci。" >&2
  exit 1
fi

require_free_port "$API_PORT"
require_free_port "$FRONTEND_PORT"

echo "启动后端 API：http://127.0.0.1:${API_PORT}"
PORT="$API_PORT" node server.cjs >"$API_LOG" 2>&1 &
API_PID=$!

echo "启动前端页面：http://127.0.0.1:${FRONTEND_PORT}"
npm exec vite -- --host "$FRONTEND_HOST" --port "$FRONTEND_PORT" >"$FRONTEND_LOG" 2>&1 &
FRONTEND_PID=$!

sleep 1

if ! kill -0 "$API_PID" >/dev/null 2>&1; then
  echo "后端启动失败，日志：$API_LOG" >&2
  exit 1
fi

if ! kill -0 "$FRONTEND_PID" >/dev/null 2>&1; then
  echo "前端启动失败，日志：$FRONTEND_LOG" >&2
  exit 1
fi

echo
echo "已启动。访问：http://localhost:${FRONTEND_PORT}"
echo "后端日志：$API_LOG"
echo "前端日志：$FRONTEND_LOG"
echo "按 Ctrl+C 可以同时停止前端和后端。"
echo

while kill -0 "$API_PID" >/dev/null 2>&1 && kill -0 "$FRONTEND_PID" >/dev/null 2>&1; do
  sleep 1
done

echo "服务异常退出，请检查：$API_LOG 和 $FRONTEND_LOG" >&2
exit 1
