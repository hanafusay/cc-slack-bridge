# ADR-003: Slackトークン3種の使い分け

## ステータス

採用済み

## コンテキスト

Slack APIの機能ごとにトークンの権限が異なり、1種類のトークンでは全機能をカバーできない。

## 決定

3種類のSlackトークンを併用する:

| トークン | 用途 |
|---------|------|
| **Bot Token** (`xoxb-`) | 通常のAPI操作（メッセージ投稿・更新、スレッド取得等）、ファイルDLの優先トークン |
| **App-Level Token** (`xapp-`) | Socket Mode接続の確立 |
| **User Token** (`xoxp-`) | `search.messages` API（catchup用）、ファイルDLのフォールバック |

## 理由

- `search.messages` APIはBot Tokenでは使えない（Slackの仕様制約）。catchup機能に必須
- ファイルDLはBot Tokenの `files:read` スコープで通常動作するが、スコープ未付与の場合にUser Tokenでフォールバックする二段階方式
- App-Level TokenはSocket Mode接続に必須（Bot Tokenとは別の認証レイヤー）

## トレードオフ

- トークン管理が複雑（`.env`に3つ管理、期限切れの監視が必要）
- User Tokenは個人アカウントに紐づくため、アカウント変更時に再発行が必要

## 関連要求

- [01_overview.md](../requirements/01_overview.md)
- [05_catchup.md](../requirements/05_catchup.md)
