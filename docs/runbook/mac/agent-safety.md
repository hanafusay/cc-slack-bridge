# Mac bot の安全設定

> **いつ読むか:** Mac bot の実行範囲、認証、機密保護の変更と障害対応を行うとき。

## 設定の所在

設定には秘密値を書かない。ホームディレクトリ下の次のファイルを使う。

| ファイル | 内容 |
|---|---|
| `~/.config/cc-slack-bridge/mac-agent-safety.json` | `claudeSettingsPath`、`codexProfile`、`repositoriesRoot`、任意の `additionalWorkingDirectories`・`credentialHosts`・`localMcpServers` |
| `claudeSettingsPath` が指す JSON | Claude の sandbox、ファイル許可・拒否、URL による MCP 許可、必要な hook と plugin |
| `~/.codex/<codexProfile>.config.toml` | Codex の `default_permissions`、`approval_policy`、`features`、`permissions` |
| `schedule-config.json` | Slack・workspace・実行モデルの既定値。安全設定のファイルとは別に管理する |

`repositoriesRoot` と追加ディレクトリは実在する絶対パスを指定する。
Claude では、それぞれに必要なファイル許可も指定する。
Codex では root を `deny`、minimal を `read` にし、作業場所を個別に許可する。
プロジェクト内の `.codex/config.toml` は別設定を注入できるため起動前に拒否する。

## 指示と認証

`lib/agent/safety-instructions.mjs` の固定指示を、Claude の追加 system prompt と Codex の developer instructions に渡す。
Slack 本文は標準入力で渡し、実行引数へ混ぜない。
Claude の会話再開は system prompt snapshot を off にして、変更後の固定指示を使用する。

Claude は `--restricted` と専用 settings を使用する。
`allowedMcpServers` は名前ではなく、HTTPS の接続先 URL で許可する。
ローカル stdio MCP が必要な場合だけ、policy の `localMcpServers` に `name`・`root`・`entrypoint` を明示する。
loader は清潔な環境の実行コマンドを組み立て、Claude 側の `serverCommand` が一致すること、MCP のソース root が Claude と Codex の両方で書込み禁止であることを検査する。
`root` は `repositoriesRoot` 配下、`entrypoint` は root 配下の通常ファイルに限定する。
MCP の各操作には `permissions.allow` が別途必要であり、業務が使う読取り操作だけを指定する。
`--strict-mcp-config` で空構成を渡すと、既存の claude.ai 接続も消えるため、通常実行には使用しない。
事前判定だけは空 MCP と空 tools のまま維持する。

`credentialHosts` は、認証環境変数名とその値を付けてよいHTTPSホストの対応表である。
公開版は外部のシークレット取得コマンドに依存しない。必要な値は利用者がlistenerの親プロセス環境へ安全に供給し、`prepareMacCredentials` は指定された環境変数だけを読み取る。
Claude の `sandbox.credentials.envVars` の `mode: mask` で秘密値を隠し、指定先の通信へだけ付与する。ワイルドカードのホスト指定は拒否する。
`credentialHosts` に列挙した値が親環境にない場合は起動せず、誤って平文のまま子プロセスへ広く公開しない。
Codex には同じ認証代行を実装していない。外部API認証が必要な処理は、対応済みの Claude 経路を使う。

## 確認と反映

1. JSON と TOML の構文、設定済みworkspaceの作業場所、必要な plugin・API・MCP を確認する。
2. 単体テストとネイティブ CLI で、許可した資料保存と拒否した秘密読取りを確認する。
3. 稼働中の子処理がないことと、自分が listener の子でないことを確認する。
4. `launchctl kickstart -k gui/$(id -u)/local.cc-slack-bridge-listener` で再起動し、PID と接続を確認する。
5. 本人名義の Slack メンションを送り、返信を API で読み返し、保存ファイルを確認する。
6. keeperの状態とlistenerのログを確認し、実行結果が期待どおり保存されることを確かめる。

listener/keeperのplistを変更しない場合は launchd の再登録は不要。
launchd の子プロセスは `/opt/homebrew/bin` を PATH の先頭に追加する。
既存文書検査が使う Python の site-packages、検査設定と hook の入口は読取りだけ許可し、変更は拒否する。
安全設定の読み込みに失敗した場合、制限を解除して復旧しない。
親が設定を修正し、ネイティブ CLI で再確認する。

## 残る制約

外部サイトへの通信全体は制限していない。
秘密値の保護は、読める業務資料の外部送信を完全に防ぐものではない。

## 公式資料

確認日: 2026-10-14。

- [Claude sandbox と認証保護](https://code.claude.com/docs/en/sandboxing)
- [Claude MCP の URL 許可](https://code.claude.com/docs/en/managed-mcp)
- [Claude CLI の restricted と system prompt](https://code.claude.com/docs/en/cli-reference)
- [Codex CLI の設定](https://learn.chatgpt.com/docs/developer-commands?surface=cli)
- [Codex の権限](https://learn.chatgpt.com/docs/permissions)
