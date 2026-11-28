# モジュール配置

このリポジトリは、ローカルMacで動くSlackブリッジとして、Slackイベントの入口、会話実行、承認、Slack API、agent実行、設定、常駐回復を分ける。データ保存先やJSON形式は配置変更とは独立に扱い、移動で変更しない。

| 場所 | 責務 |
|---|---|
| `bin/` | listenerとagent CLIの入口 |
| `lib/bridge/conversation/` | intake、thread queue、実行、進捗表示、session ledger、catchup |
| `lib/bridge/approval/` | 承認カード、下書き、通常承認の短命状態 |
| `lib/bridge/slack/` | Slack API、Block Kit、通常返信、streaming、markdown/table整形 |
| `lib/bridge/integrations/` | 任意のローカル返信処理の読み込み |
| `lib/agent/` | Claude/Codex実行、子プロセス環境、sandbox、artifact収集、workspace実行制御 |
| `lib/config/` | 設定ファイル、runtime path、workspace/profile/allowlist の解決 |
| `lib/runtime/` | 単一起動、service/keeper連携、watchdog、DNS回復、失敗通知 |
| `lib/shared/` | logger、datetime、file lock、dotenv読込 |
| `deploy/mac/` | launchd生成・登録・keeperなどMac常駐用の資材 |
| `deploy/slack/` | Slack app manifest |
| `scripts/verify/` | 明示的な検証入口。local smokeは外部送信しない。Slack E2Eは明示flagとtest configを要求する |

依存の大枠は `test/architecture-boundaries.test.mjs` が固定する。特に `lib/agent` から `lib/bridge` へ逆流させない。

## 実行時データ

既定の実効パスはリポジトリ直下の `data/` と `logs/`。path resolution は `lib/config/runtime-paths.mjs` に集約し、テストが `CC_SLACK_BRIDGE_DATA_DIR` / `CC_SLACK_BRIDGE_LOG_DIR` / `CC_SLACK_BRIDGE_CONFIG_PATH` / `CC_SLACK_BRIDGE_ALLOWLIST_PATH` で明示的に変える。
