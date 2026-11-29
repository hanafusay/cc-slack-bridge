# cc-slack-bridge

SlackからClaude Code / Codex CLIを呼び出すブリッジです。
メンションへの応答、スレッドでのセッション継続、承認付きの返信、進捗表示に対応します。
定期実行やジョブ管理は別のアプリで行います。

## 必要なもの

- Node.js 24.22.1以上、25未満
- Claude Code CLIまたはCodex CLIと、利用者自身の認証
- Socket Modeを有効にしたSlack App

## Macでのセットアップ

```bash
npm ci
cp .env.example .env
cp config.example.json config.json
cp allowlist.example.json allowlist.json
```

`.env`にSlackの認証情報を設定します。
`config.json`にはチャンネル、利用者、workspaceの絶対パス、実行エンジンを設定します。
`allowlist.json`にも同じ管理者のSlackユーザーIDを登録します。
実設定・認証情報・ログ・実行状態はGit管理から除外しています。

旧バージョンで`schedule-config.json`を使っている場合は、listenerを停止した状態で`config.json`へリネームしてから起動します。

```bash
mv schedule-config.json config.json
```

Macの実行制限は、次のexampleをホームディレクトリへ配置します。

```bash
mkdir -p ~/.config/cc-slack-bridge ~/.codex
cp examples/mac-agent-safety/mac-agent-safety.example.json ~/.config/cc-slack-bridge/mac-agent-safety.json
cp examples/mac-agent-safety/claude-settings.example.json ~/.config/cc-slack-bridge/claude-settings.json
cp examples/mac-agent-safety/codex-profile.example.toml ~/.codex/example.config.toml
```

`mac-agent-safety.json`の`__CLAUDE_SETTINGS_PATH__`と`__REPOSITORIES_ROOT__`、および`claude-settings.json`の`__REPOSITORIES_ROOT__`を実在する絶対パスへ置き換えます。
`codexProfile`（既定は`example`）は`~/.codex/<codexProfile>.config.toml`のファイル名と一致させます。
詳細は[Mac botの安全設定](docs/runbook/mac/agent-safety.md)を確認してください。

```bash
node bin/listener.mjs
```

常駐させる場合は、利用者のホームディレクトリとcheckoutの場所からplistを生成します。

```bash
make setup-launchd
make install-launchd
```

登録するジョブは`local.cc-slack-bridge-listener`と`local.cc-slack-bridge-keeper`です。
解除する場合は`make uninstall-launchd`を実行します。

## プロファイルとworkspace

`bot-profiles/`にアシスタント、ヘルパー、ギャルの初期サンプルがあります。
これらは初期テンプレートです。公開配布の既定は`assistant`です。
`defaults.botProfile`で使用するプロファイルを選びます。
利用者は`profile.json`の表示名・応答文・リアクションと、`persona.md`の指示を変更できます。
独自プロファイルは`bot-profiles/<id>/`に`profile.json`と`persona.md`を置き、設定へ同じ`<id>`を指定します。Git管理外に残したローカルプロファイルも同じ手順で利用できます。
サンプルが指定するカスタム絵文字を使用する場合は、Slack側にも絵文字を登録してください。

workspaceは、エージェントが資料とファイルを扱う作業ディレクトリです。
`bots`と`workspaces`で、チャンネルごとのworkspaceと応答対象者を指定します。
スレッド初回に選んだworkspaceは、セッション継続中も維持します。
`slack.ownerName`を設定すると、管理者のSlackメンションに加えて名前を含む投稿も確認対象にします。

## ローカル拡張

利用者固有の返信処理は、Git管理外の`local/reply-handler.mjs`へ置けます。
ファイルがない場合、通常のSlack対話だけで動作します。
`examples/reply-handler.mjs`をコピーして、次の同期関数を実装します。

- `findReply(message)`：対象の返信に一致する情報を返す。一致しない場合は`null`
- `buildContext(task, message)`：エージェントへ渡す追加の指示を返す
- `pendingTasks()`：返信回収の対象を返す。各要素に`allowedUser`、`slackChannel`、`slackThreadTs`を指定する

共通処理は、通常のallowlistとチャンネル制限を適用します。
拡張ファイルが壊れている場合は、読み込みエラーとして起動を停止します。

## テスト

```bash
npm test
node scripts/verify/local-smoke.mjs
```

テストはexampleと架空のデータを使い、外部サービスへ接続しません。
実Slackの確認は、専用のテスト設定を渡したときだけ実行します。

```bash
CC_SLACK_BRIDGE_VERIFY_SLACK=1 CC_SLACK_BRIDGE_CONFIG_PATH=/path/to/test-config.json \
  node scripts/verify/slack-bridge-e2e.mjs
```

## 開発資料

- [変更時のルール](AGENTS.md)
- [モジュール構成](docs/architecture/module-layout.md)
- [要求](docs/requirements/)
- [設計判断](docs/adr/)

## ライセンス

[MIT](LICENSE)。
