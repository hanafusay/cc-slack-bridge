# cc-slack-bridge

SlackとClaude Code / Codexを中継する。概要と設定手順は[README](README.md)を読む。
定期実行・ジョブ管理・管理UIは対象外。

## 変更時のルール

- Slackの受信・会話継続・承認・返信は`lib/bridge/`、CLI実行は`lib/agent/`、設定は`lib/config/`、常駐処理は`lib/runtime/`、共通処理は`lib/shared/`へ置く。
- 依存の向きとimport先の存在は`test/architecture-boundaries.test.mjs`で検査する。
- 実設定はignoreし、Gitにはexampleだけを入れる。実在する利用者・組織・アカウントの識別子、認証情報、運用履歴はコード・テスト・文書へ追加しない。
- 業務専用の処理はGit管理外の`local/`へ置く。ローカル拡張が無いcloneでも共通機能を利用できる状態を保つ。
- 設定や保存形式を変更した場合は、既存の利用者が移行できる手順を示す。
- agent child processへSlackの認証情報を渡さない。同一Slack Appのlistenerを複数起動しない。
- workspaceごとに独立したCLI認証を使う。refresh tokenを複製して共有しない。
- 起動や外部送信を伴う検証は、指定されたテスト環境だけで行う。

## 検証

コード変更後は[verify-changes](.claude/skills/verify-changes/SKILL.md)を読む。
単体テストとローカルsmokeを実行する。
実Slackで確認していない範囲は、単体テストのみと明記する。

## 文書

文書の種類と更新手順は[docs/AGENTS.md](docs/AGENTS.md)に従う。
仕様変更は要求文書、方式の変更はADR、操作の変更はrunbookへ反映する。
