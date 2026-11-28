# 01. システム概要

## 目的

Slackをインターフェースとして、Claude Code CLIまたはCodex CLIをローカルMac上の作業に接続する。Slackで話しかけると、設定したworkspaceでエージェントが応答する。

## スコープ

本システムは次の2つの常駐プロセスを持つ。

| プロセス | 役割 |
|---|---|
| **Listener** | Slackイベント（メンション・ボタン押下・スレッド返信）を受信し、エージェント実行とSlack返信を行う |
| **Keeper** | listener の停止を検知し、launchd 経由で再起動する |

定期実行、ジョブ管理、管理UIは本リポジトリの対象外とし、必要な場合は利用者が別の仕組みで運用する。

## ユーザーモデル

- **許可リスト内ユーザー**（管理者を含む）: アシスタントに直接メンションできる。詳細は [10_allowlist](10_allowlist.md)
- **許可リスト外のユーザー**: 承認フロー経由でのみアシスタントと対話できる。詳細は [03_approval-flow](03_approval-flow.md)
- 管理者の識別: Slack User ID（`AUTHORIZED_USER`）

## 制約・前提

| 制約 | 理由 |
|---|---|
| macOS専用 | launchdによる常駐化と復旧に依存する |
| Socket Mode | ローカルMacから外向き接続で受信し、公開Webhookを不要にする |
| CLIのサブプロセス起動 | Claude Code / Codex を独立プロセスとして実行する |
| Slackトークン3種 | Bot Token（API操作）、App-Level Token（Socket Mode）、User Token（検索と取得の補助） |
