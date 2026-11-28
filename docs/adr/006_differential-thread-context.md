# ADR-006: スレッド履歴の差分コンテキスト送信

## ステータス

採用済み

## コンテキスト

resume時にスレッドの全履歴をプロンプトに含めている。resumeされたセッションは過去の会話を既に記憶しているため、全履歴の再送はトークンの無駄遣いになる。長いスレッド（10往復超の読書セッション等）では顕著。

## 決定

thread-storeに `lastProcessedTs` フィールドを追加し、prompt-builderで差分フィルタを行う:

- 新規セッション（`lastProcessedTs` なし）: 従来通り全履歴を含める
- resumeセッション（`lastProcessedTs` あり）: それ以降の新規メッセージのみ含める

## 理由

Slackの `ts`（タイムスタンプ）が時系列順の一意IDとして使えるため、シンプルな数値比較で差分が取れる。追加のインデックスやデータ構造は不要。

## トレードオフ

- 既存エントリには `lastProcessedTs` がないため、初回resumeは全履歴送信になる（自然移行、マイグレーション不要）
- メッセージ編集・削除は検知しない（Slackの通常利用では稀であり、影響は軽微）

## 関連要求

- [07_session-management.md](../requirements/07_session-management.md)
