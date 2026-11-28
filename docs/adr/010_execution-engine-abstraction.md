# ADR-010: 実行エンジン抽象化

## ステータス

採用済み

## 日付

2026-06-15

## 結論

エージェント実行の共通入口を `lib/agent/skill-runner.mjs` に置き、Claude固有処理を `lib/agent/claude-runner.mjs`、Codex固有処理を `lib/agent/codex-runner.mjs` に分離する。呼び出し側はengine名と共通オプションだけを渡す。

## 背景

Claude CodeとCodex CLIでは、起動引数、セッション再開、進捗イベント、コスト取得の形式が異なる。差異を呼び出し側へ広げると、メンション応答や下書き生成ごとに分岐が増える。

## 決定

- `runSkill()` がengineを判定して各runnerへ委譲する
- 共通戻り値は `result`、`cost`、`sessionId`、`numTurns`、`isError`、`subtype`、`errorDetail` とする
- 進捗通知は共通形式へ変換して返す
- workspaceごとの直列化はengineに関係なく `runSkill()` 側で行う
- engineとmodelは `schedule-config.json` で切り替える

## 検討した代替案

### 代替案1: Claudeだけに固定する

- 長所: 実装が最も単純
- 短所: 利用者がCLIや課金体系を選べない
- 採用しなかった理由: engine差異を閉じ込めるコストより、切替可能にする利点が大きいため

### 代替案2: 呼び出し側ごとにrunnerを選ぶ

- 長所: 共通dispatchが不要
- 短所: engine追加時に複数箇所を直す必要がある
- 採用しなかった理由: dispatchを1箇所に閉じ込めたほうが回帰を防げるため

## 影響

### 良い影響

engineを設定だけで切り替えられ、差異がrunner内に限定される。

### 悪い影響

共通戻り値へ合わせるため、engine固有の詳細情報は一部失われる。CodexではClaude固有の制限オプションを使えない。

## 見直す条件

別engineを追加する場合、または常駐型APIへ移行する場合は共通契約を再検討する。

## 関連文書

- [engine切替手順](../runbook/engine-switch.md)
