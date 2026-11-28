#!/bin/bash
# Keeper: external watchdog for the cc-slack-bridge listener.
#
# 意図: launchd の KeepAlive=true は、短時間に複数回 crash すると諦めて
# 再起動をやめる挙動を起こすことがある（2026-06-09 に発生：
# DNS resolution failure → listener 自爆 → caffeinate 道連れ → launchd 諦め）。
# その「完全停止」状態を最大1分で復活させる外部監視。
#
# launchd は deploy/mac/keeper.sh を StartInterval=60 で起動する。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
LISTENER_LABEL="local.cc-slack-bridge-listener"
PLIST_PATH="${REPO_DIR}/deploy/mac/launchd/${LISTENER_LABEL}.plist"
LOG_FILE="${REPO_DIR}/logs/keeper.log"
UID_NUM="$(id -u)"

log() {
  echo "$(date '+%Y-%m-%dT%H:%M:%S%z') $*" >> "${LOG_FILE}"
}

# プロセス生存確認のみ（最小実装）。
# WebSocket 切断中でも bin/listener.mjs プロセス自体が生きていれば
# 内蔵 watchdog が再接続を頑張る設計なのでここでは触らない。
if pgrep -f "${REPO_DIR}/bin/listener\.mjs" >/dev/null 2>&1; then
  exit 0
fi

log "listener not running — attempting revival"

# 残骸が launchd に登録されていれば bootout（成功/失敗どちらでも続行）
launchctl bootout "gui/${UID_NUM}/${LISTENER_LABEL}" >/dev/null 2>&1 || true
sleep 1

if ! launchctl bootstrap "gui/${UID_NUM}" "${PLIST_PATH}" >/dev/null 2>&1; then
  log "bootstrap FAILED — manual intervention required"
  exit 1
fi

sleep 3

if pgrep -f "${REPO_DIR}/bin/listener\.mjs" >/dev/null 2>&1; then
  log "listener revived"
else
  log "listener still not running after bootstrap — manual intervention required"
  exit 1
fi
