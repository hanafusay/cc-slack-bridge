# 実行エンジン切替（claude / codex）

> **いつ読むか:** 対話応答に使うCLIをclaudeとcodexで切り替えるとき。モデルの変更もここ。

スキル実行に使うCLIを `schedule-config.json` の設定で切り替える。コード変更は不要。

## 設定キー

| キー | 値 | 意味 |
|------|-----|------|
| `engine` | `"claude"`（既定）/ `"codex"` | 実行に使うCLI |
| `codexModel` | モデル名 | codexに渡すモデル。未指定ならCodex側の既定に任せる |
| `codexReasoningEffort` | `"low"` / `"medium"` / `"high"` 等 | codexの推論強度 |
| `claudeModel` | モデル名 | claudeに渡すモデル |
| `listenerClaudeModel` | モデル名 | listener経路だけで使うclaudeモデル。未設定なら `claudeModel` |

listener経路（メンション・スレッド返信）は `defaults.engine` を参照する。`defaults.claudeModel` はファイルを読み直すため、モデル変更はlistener再起動なしで次の実行から効く。

## 切替手順

1. `schedule-config.json` の `defaults.engine` を変更し、必要ならモデル設定も追加する
2. listenerを再起動する

```bash
launchctl kickstart -k gui/$(id -u)/local.cc-slack-bridge-listener
```

## Codexを使う前の準備

```bash
npm i -g @openai/codex
codex login
```

- 認証情報は `~/.codex/auth.json` に保存される。このファイルは秘密情報として扱い、閲覧・共有・commitしない。
- launchd環境で `codex` が見つからない場合は、`.env` の `CODEX_CLI_PATH` に絶対パスを設定する。

## 制約（codexエンジン時）

- `maxTurns` と `disallowedTools` は無効。
- USDコストは取得できないため `cost` は常に0になる。代わりにトークン使用量を記録する。
- エンジン切替後、既存スレッドの会話は引き継がれない。セッションID体系が異なるため、切替後の返信は新規会話になる。
