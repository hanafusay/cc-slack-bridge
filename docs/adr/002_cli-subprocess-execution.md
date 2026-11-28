# ADR-002: Claude Code CLI サブプロセス起動（SDK→CLI移行）

## ステータス

採用済み（SDK方式から移行）

## コンテキスト

Claude Codeとの統合方式として、Node.js SDK（ライブラリ）とCLI（サブプロセス起動）の2つの選択肢があった。

## 決定

Claude Code CLI (`claude --print --output-format stream-json`) を `child_process.spawn` でサブプロセスとして起動する。

## 理由

- **並列実行が可能**: 各スキルが独立プロセスのため排他制御不要。初期実装のSDK方式では同時実行でリソース競合によるcrashが発生していた
- **ファイルロック不要**: SDK時代に必要だったファイルロック機構を撤廃できた
- **シンプルさ**: spawn + stream-json パースだけで済み、SDKのバージョン追従が不要

## トレードオフ

- CLIの起動オーバーヘッド（プロセス生成コスト）がある
- CLIのstream-json出力フォーマットに依存（CLIのアップデートで壊れる可能性）
- 親プロセス（Node.js）とClaude Code（別プロセス）間の状態共有ができない

## 関連要求

- [01_overview.md](../requirements/01_overview.md)
