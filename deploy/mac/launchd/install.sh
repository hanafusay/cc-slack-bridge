#!/bin/bash
# install.sh — Register launchd plist files
#
# Usage: ./install.sh [--uninstall]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
LAUNCH_AGENTS_DIR="$HOME/Library/LaunchAgents"

if [ ! -d "$REPO_ROOT/.git" ]; then
  echo "Run only from the deployment checkout, not a linked worktree." >&2
  exit 1
fi
mkdir -p "$LAUNCH_AGENTS_DIR" "$REPO_ROOT/logs"

if [ "${1:-}" = "--uninstall" ]; then
  echo "Uninstalling cc-slack-bridge jobs..."
  for plist in "$SCRIPT_DIR"/local.cc-slack-bridge-*.plist; do
    [ -f "$plist" ] || continue
    name="$(basename "$plist" .plist)"
    echo "  Unloading $name..."
    launchctl bootout "gui/$(id -u)/$name" 2>/dev/null || true
    rm -f "$LAUNCH_AGENTS_DIR/$(basename "$plist")"
    echo "  Removed $name"
  done
  echo "Done."
  exit 0
fi

# 以前の構成で作られた同prefixの旧ジョブが残っていると二重実行になり得るため、登録前に停止して外す。
# listener / keeper はこのリポジトリが管理する現行ジョブ。
# bootout は「未登録」と「停止失敗」を分ける。停止失敗時に plist だけ消すと、見えない旧jobが
# 動き続けて二重実行になるため、停止を確認できるまで symlink は残し、登録処理も成功扱いにしない。
retired_names=$(
  {
    for link in "$LAUNCH_AGENTS_DIR"/local.cc-slack-bridge-*.plist; do
      [ -e "$link" ] || [ -L "$link" ] || continue
      basename "$link" .plist
    done
    launchctl list | awk '$3 ~ /^local\.cc-slack-bridge-/ { print $3 }'
  } | sort -u | awk '$0 !~ /^local\.cc-slack-bridge-(listener|keeper)$/'
)
retired_failed=()
for name in $retired_names; do
  [ -n "$name" ] || continue
  link="$LAUNCH_AGENTS_DIR/$name.plist"
  print_status=0
  print_output=$(launchctl print "gui/$(id -u)/$name" 2>&1) || print_status=$?
  if [ "$print_status" -eq 0 ]; then
    bootout_status=0
    bootout_output=$(launchctl bootout "gui/$(id -u)/$name" 2>&1) || bootout_status=$?
    if [ "$bootout_status" -eq 0 ]; then
      echo "  Removed retired job: $name"
      rm -f "$link"
    else
      echo "  !! FAILED to stop retired job: $name: $(printf '%s' "$bootout_output" | head -n 1)" >&2
      retired_failed+=("$name")
    fi
  elif printf '%s\n' "$print_output" | grep -Eq 'Could not find service|No such process|not found'; then
    echo "  Removing unloaded retired plist: $name"
    rm -f "$link"
  else
    echo "  !! FAILED to inspect retired job: $name: $(printf '%s' "$print_output" | head -n 1)" >&2
    retired_failed+=("$name")
  fi
done

if [ ${#retired_failed[@]} -gt 0 ]; then
  echo "⚠ 旧ジョブを停止できませんでした: ${retired_failed[*]}" >&2
  echo "  二重実行を避けるため listener/keeper の登録へ進みません。launchctl print gui/\$(id -u)/<name> で原因を確認し、停止後にやり直してください。" >&2
  exit 1
fi

echo "Installing cc-slack-bridge jobs..."

# Cleanup orphaned jobs (symlinks pointing to deleted plist files)
for link in "$LAUNCH_AGENTS_DIR"/local.cc-slack-bridge-*.plist; do
  [ -L "$link" ] || continue
  if [ ! -e "$link" ]; then
    name="$(basename "$link" .plist)"
    echo "  Removing orphaned: $name"
    launchctl remove "$name" 2>/dev/null || true
    rm -f "$link"
  fi
done

# このループは bootout（停止）してから bootstrap（起動）する。bootstrap が失敗した
# ときに set -e で即死すると、停止させたジョブが停止したまま残り、しかも以降のジョブは
# 手つかずになる。260729 に listener（Slack ブリッジ本体）でこれが起きて数分停止した。
# なので bootstrap の失敗は致命傷にせず、リトライしてから記録して先へ進み、最後に
# まとめて報告する。常駐プロセスは終了に時間がかかり、bootout 直後の bootstrap が
# Input/output error(5) になることがあるため、リトライには待ち時間を入れる。
failed=()
for plist in "$SCRIPT_DIR"/local.cc-slack-bridge-*.plist; do
  [ -f "$plist" ] || continue
  name="$(basename "$plist" .plist)"
  target="$LAUNCH_AGENTS_DIR/$(basename "$plist")"

  launchctl bootout "gui/$(id -u)/$name" 2>/dev/null || true

  ln -sf "$plist" "$target"
  echo "  Linked: $target"

  loaded=0
  for attempt in 1 2 3; do
    if launchctl bootstrap "gui/$(id -u)" "$target" 2>/dev/null; then
      loaded=1
      break
    fi
    sleep "$attempt"
  done
  if [ "$loaded" = 1 ]; then
    echo "  Loaded: $name"
  else
    echo "  !! FAILED to load: $name"
    failed+=("$name")
  fi
done

echo ""
echo "Installed jobs:"
launchctl list | grep local.cc-slack-bridge || echo "  (none found)"

# リンク済みなのにロードされていないものを検出する。「途中で止まったことに
# 気づかないまま停止状態が残る」のが一番まずいので、必ず名指しで出す。
echo ""
unloaded=()
for link in "$LAUNCH_AGENTS_DIR"/local.cc-slack-bridge-*.plist; do
  [ -e "$link" ] || continue
  name="$(basename "$link" .plist)"
  # ラベルを直接引いて終了コードで判定する。`launchctl list | grep <name>` は
  # 区切り文字（タブ/スペース）や部分一致に依存して誤検出するので使わない。
  launchctl list "$name" >/dev/null 2>&1 || unloaded+=("$name")
done

if [ ${#unloaded[@]} -gt 0 ]; then
  echo "⚠ リンク済みだが未ロード (${#unloaded[@]}件):"
  for n in "${unloaded[@]}"; do echo "    $n"; done
  echo ""
  echo "  復旧: launchctl bootstrap gui/\$(id -u) ~/Library/LaunchAgents/<name>.plist"
  echo "  listener が入っていたら Slack ブリッジが止まっているので最優先で戻すこと。"
  exit 1
fi

if [ ${#failed[@]} -gt 0 ]; then
  echo "⚠ bootstrap に失敗したジョブがあります: ${failed[*]}" >&2
  exit 1
fi

echo "✓ All jobs loaded."
