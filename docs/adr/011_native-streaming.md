# ADR-011: Slackネイティブストリーミングを採用する

## ステータス

採用済み

## 日付

2026-07-28

## 結論

listener経路の進捗表示にはSlackのネイティブストリーミングを使い、完了後に `chat.update` で最終表示へ組み直す。従来の `chat.update` による進捗表示はフォールバックとして残す。

## 背景

従来は `lib/bridge/conversation/execute-and-reply.mjs` と `lib/bridge/slack/message-formatter.mjs` が進捗メッセージを定期的に更新していた。表示は柔軟だが、更新間隔とAPI呼び出し数の制約があり、実行中の文章を自然に流せない。

## 決定

- `schedule-config.json` の `defaults.streaming` で切り替え、既定はOFFにする
- ストリーミング対象はスレッド内返信を持つlistener経路に限定する
- `lib/bridge/slack/stream-reply.mjs` がSlackストリームへの差分送信を担当する
- 進捗イベントは `lib/bridge/conversation/progress-reporters.mjs` で共通形式から変換する
- 完了後は `lib/bridge/slack/message-formatter.mjs` が最終ブロックを組み、`chat.update` で置き換える
- ストリーム開始や継続に失敗した場合は、従来の `chat.update` 進捗へフォールバックする
- Markdown表の変換は `lib/bridge/slack/md-to-mrkdwn.mjs` と `lib/bridge/slack/md-table.mjs` が担当する

## 検討した代替案

### 代替案1: 既存の定期 `chat.update` だけを使う

- 長所: 表示構造を完全に制御できる
- 短所: 更新間隔が必要で、長い生成中の見え方が不自然になる
- 採用しなかった理由: Slackネイティブの表示に任せられる範囲は任せたほうが滑らかなため

### 代替案2: 完了まで何も表示しない

- 長所: 実装が単純でAPI呼び出しが少ない
- 短所: 実行が止まっているように見える
- 採用しなかった理由: 長時間実行では進捗が必要なため

## 影響

### 良い影響

実行中の文章を滑らかに表示でき、完了後は情報量の多い最終ブロックへ整えられる。障害時は従来方式へ戻せる。

### 悪い影響

ストリーミングと従来表示の2経路を保守する必要がある。Slack側の仕様変更の影響を受ける。

## 見直す条件

Slackのストリーミング仕様が安定し、フォールバック利用率がほぼ0になった場合は従来経路の縮小を検討する。

## 関連文書

- [実行パイプライン](../requirements/08_execution-pipeline.md)
