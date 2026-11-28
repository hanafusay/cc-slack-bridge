---
name: allowlist
description: cc-slack-bridgeのローカルallowlistに利用者を追加・削除する。
---
# 許可ユーザーの変更

`CC_SLACK_BRIDGE_ALLOWLIST_PATH`で指定されたファイル、またはリポジトリ直下の`allowlist.json`を編集する。
ファイルが無い場合は`allowlist.example.json`から作る。

1. 利用者が指定したSlackユーザーIDと対象操作を確認する。
2. 現在のallowlistを読み、重複追加や存在しないユーザーの削除を避ける。
3. 設定ファイルの`slack.authorizedUser`に指定された管理者を残す。
4. 変更後のJSONを検証する。変更対象の利用者と結果を報告する。

allowlistは実在する利用者の情報を含むため、Git管理から除外する。
実値をcommitや公開用exampleへコピーしない。
