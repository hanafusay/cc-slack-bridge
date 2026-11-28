# Mac用Slackアプリの作成・復旧

> **いつ読むか:** Slackアプリを新規作成・再作成するとき、または権限とイベント設定を変更したとき。

Mac用アシスタントは [Manifest](../../../deploy/slack/mac-app-manifest.json) から再作成する。Manifestには権限、イベント購読、表示設定を保存する。トークン、Client Secret、Signing Secretは保存しない。

## 事前に残す情報

1. 現在のManifestを書き出し、リポジトリのManifestと比較する
2. Botが参加しているチャンネルをGit管理外の復旧用ファイルへ保存する
3. `data/` のスレッド情報と承認情報をGit管理外へバックアップする
4. `auth.test` で旧Bot IDを確認する。IDやトークンの値はGit・ログへ残さない
5. 新アプリの確認が終わるまで旧アプリを削除しない

## 新しいアプリを作成する

1. [Slackのアプリ管理](https://api.slack.com/apps)で Create New App を選び、From a manifest から対象ワークスペースを選ぶ
2. 保存済みManifestを貼り付けて作成する
3. Display Informationでアイコンを設定し、必要な共同管理者を登録する
4. Basic Informationで `connections:write` を持つApp-Level Tokenを発行し、`SLACK_APP_TOKEN` として安全な場所へ保存する
5. OAuth & Permissionsからインストールし、Bot Tokenを `SLACK_BOT_TOKEN`、User Tokenを `SLACK_USER_TOKEN` として保存する
6. 保存した参加先へ新Botを招待する。非公開チャンネルは参加権限のあるメンバーが招待する
7. 新Bot IDをローカル設定へ反映し、旧Bot宛ての依頼と承認待ちは必要に応じて作り直す

現在のlistenerは `lib/shared/load-env.mjs` がGit管理外の `.env` を読み込む。同名の環境変数があれば環境変数を優先する。秘密値をコマンド引数、Git、plist、ログへ書かない。

## 切替後の確認

1. 新しいBot TokenとUser Tokenで `auth.test` が成功することを確認する
2. listenerを再起動する

   ```bash
   launchctl kickstart -k gui/$(id -u)/local.cc-slack-bridge-listener
   ```

3. 新Botへのメンション、スレッド継続、承認ボタン、停止中メンションの回収を確認する
4. 失敗したら旧アプリの認証情報へ戻してlistenerを再起動する。新旧アプリのトークンを混ぜない
5. 確認が成功してから旧アプリを削除する

## 設定変更後の保存

SlackのApp ManifestからJSONを書き出し、リポジトリのManifestを更新する。ワークスペース固有のIDや個人情報は除き、権限・イベント・表示設定を比較する。トークンを差分へ含めない。
