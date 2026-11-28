# 08. 実行パイプラインとメッセージ整形

## 目的

Listenerが使う実行パイプライン。Claude Code / Codexの起動から結果のSlack投稿までを一元化し、一貫した表示を提供する。

## 要求

- Listener内の各経路が同じパイプラインを使い、表示の一貫性を保つ
- 実行中は進捗をリアルタイム表示する
- 完了時は中間過程と最終結果を視覚的に区別して表示する
- Slackの表示制約（文字数制限・折りたたみ）に対応する
- Claude Codeの出力（Markdown）をSlackの表示形式（mrkdwn）に変換する

## 期待される振る舞い

### 進捗表示（実行中）

- 実行開始時にcontext block（小さいグレー文字）でランダムな進捗メッセージを投稿
- 1.5秒間隔でリアルタイム更新:
  - ランダム進捗メッセージ（8種: 「🤖 確認しています...」等）
  - 直近の💬アシスタント要約（最大2件）
  - 直近の🔧ツール呼び出し（最大3件）
- 全てcontext block（小さいグレー文字）で表示

### 完了メッセージ

実行完了時、進捗メッセージを以下の構造で上書きする:

1. **中間メッセージ**（複数回応答があった場合）→ context block（小さいグレー文字）。各メッセージの先頭行を最大5件表示
2. **最終メッセージ** → section block（通常サイズの文字）。Markdown→mrkdwn変換済み
3. **フッター** → divider + context block。`🔧 N tools · 実行時間 · API換算コスト`。ただし engine=codex 時は API換算コストの代わりに、実行に使った model / reasoning effort / レート制限の消費率（used_percent。直近ウィンドウの使用割合）を表示する（codex は USD 課金額を返さないため）

ストリーミング経路（listener）も同じ構造に揃える。ストリーミング中は本文の見た目を落とせない（送れる chunk は markdown_text / task_update / plan_update の3種だけ）ため、流し終えてから `chat.update` でブロックを組み直す。先頭にツールカードが付き、ツール数はカードの見出しが持つのでフッターからは落とす。詳細は [ADR-011](../adr/011_native-streaming.md)。

### 長文メッセージの分割

Slackのsection blockはtext上限3,000文字。これを超えるとAPIエラーになる。
また、長いテキストはデフォルトで「See more」折りたたみが表示される（section blockの `expand` プロパティで制御可能）。

最終メッセージが制限を超える場合、段落境界（`\n\n`）で複数のsection blockに分割する。

### エラー時

Claude Code CLIがクラッシュした場合、進捗メッセージを `❌ 実行エラー: {エラーメッセージ}` で上書きする。

### Markdown→mrkdwn変換

Claude Codeの出力はMarkdown形式。Slackに投稿する前にmrkdwn形式に変換する（見出し・太字・イタリック・リンク・コードブロック等）。

## 制約

- 進捗更新間隔: 1.5秒（Slack APIのレート制限を考慮）
- section blockのtext上限: 3,000文字（Slack公式仕様）。実装では2,800文字で分割しマージン確保
