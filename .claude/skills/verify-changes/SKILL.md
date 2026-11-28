---
name: verify-changes
description: cc-slack-bridgeの変更をテストし、リリース前に動作を確認する。
---
# 変更の検証

## 自動テスト

- `npm test`で単体テストを実行する。
- `node scripts/verify/local-smoke.mjs`で、外部送信を伴わない起動確認を行う。
- 新規clone相当の環境でexampleから設定を作り、ローカル専用ファイルへの依存がないことを確かめる。
- 失敗したテストは修正し、変更内容に対応する検査を通してから統合する。

## 実Slackでの確認

受信条件・返信・承認・streamingを変更した場合は、指定されたテスト用Appとチャンネルで確認する。
利用者の本番listenerを勝手に起動しない。

```bash
CC_SLACK_BRIDGE_VERIFY_SLACK=1 CC_SLACK_BRIDGE_CONFIG_PATH=/path/to/test-config.json \
  node scripts/verify/slack-bridge-e2e.mjs
```

初回のメンションと同じスレッド内での返信を確認し、Slack APIで結果を読み返す。
承認フローは、利用者以外からの投稿と承認操作の両方を確認する。
実機で確認できなかった機能は、単体テストのみと報告する。

## 統合前

差分、設定変更、データ移行、テスト結果を確認する。
ローカル設定、認証情報、実在する利用者の値をcommitへ含めない。
