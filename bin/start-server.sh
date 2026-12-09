#!/usr/bin/env bash
# 跨机器自适应 Node 启动脚本（兼容 Apple Silicon Homebrew / Intel / nvm / fnm / volta / asdf）
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for p in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node"
  do
    if [ -x "$p" ]; then
      echo "$p"
      return 0
    fi
  done
  # 兜底扫描 nvm 最新版本
  if [ -d "$HOME/.nvm/versions/node" ]; then
    local latest
    latest="$(ls -1d "$HOME/.nvm/versions/node"/v*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$latest" ] && [ -x "$latest" ]; then
      echo "$latest"
      return 0
    fi
  fi
  return 1
}

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "[ios-simulator] 未找到 Node.js (需要 Node 18+)" >&2
  exit 127
fi

exec "$NODE_BIN" "${PLUGIN_ROOT}/server/index.mjs" "$@"
