# Mac 障害対応（listener が反応しない・落ちる）

> **いつ読むか:** アシスタントが反応しないとき。listener の停止、クラッシュループ、DNS障害、無応答の切り分けと復旧。

## 最初に見る場所

```bash
launchctl print gui/$(id -u)/local.cc-slack-bridge-listener | sed -n '1,80p'
tail -n 200 logs/launchd-listener.stderr.log
tail -n 200 logs/listener.log
pgrep -fa 'bin/listener.mjs'
```

keeperが動いているかも確認する。

```bash
launchctl print gui/$(id -u)/local.cc-slack-bridge-keeper | sed -n '1,60p'
tail -n 100 logs/launchd-keeper.stderr.log
```

## 停止と再開

keeperを先に止めてからlistenerを止める。keeperだけを残すと、停止したlistenerを再起動する。

```bash
launchctl bootout gui/$(id -u)/local.cc-slack-bridge-keeper
launchctl bootout gui/$(id -u)/local.cc-slack-bridge-listener
pgrep -fa 'bin/listener.mjs'
```

再開はlistener、keeperの順で行う。

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.cc-slack-bridge-listener.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.cc-slack-bridge-keeper.plist
```

全部を入れ直す場合は次を使う。

```bash
make uninstall-launchd
make setup-launchd
make install-launchd
```

## 防御層

| 症状 | 救う層 | 仕組み |
|---|---|---|
| プロセス停止 | keeper | listener不在を検知してbootout/bootstrapする |
| WebSocketの無応答 | listener内watchdog | 切断または不健全状態が続いたらexitし、launchdへ再起動させる |
| 起動中ハング | 起動タイムアウト | `app.start()` が時間内に終わらなければexitする |
| 停止中の取り逃し | catchup | 起動時と定期処理で未処理メンションを再スキャンする |
| OS側DNSキャッシュの破損 | DNS fallback / recovery | 必要時にresolver cacheを初期化する |

## DNS障害の切り分け

次の1コマンドで、OSの `getaddrinfo` 経由とDNSサーバーへの直接問い合わせを比較する。

```bash
node -e "const d=require('dns');d.lookup('slack.com',(e,a)=>console.log('lookup:',e?e.code:a));d.resolve4('slack.com',(e,a)=>console.log('resolve4:',e?e.code:a))"
```

- `lookup` だけ失敗し `resolve4` が成功する: OS側キャッシュの問題。DNS recoveryが対象
- 両方失敗する: ネットワークまたはDNSサーバー側の問題
- `dig` / `host` はgetaddrinfoを通らないため、この切り分けには使わない

通常は `lib/runtime/dns-recovery.mjs` が自動復旧する。手動で直す場合は次を使う。

```bash
sudo dscacheutil -flushcache
sudo killall -HUP mDNSResponder
```

## sudoers の設置手順

`lib/runtime/dns-recovery.mjs` がパスワード無しで2つの固定コマンドだけを実行できるようにする。配布ファイルの `example-user` は、そのまま使わず自分のMacユーザー名へ置き換える。

1. 自分のユーザー名を確認し、ローカルコピーを作る。

   ```bash
   whoami
   cp deploy/mac/dns-recovery.sudoers /tmp/dns-recovery.sudoers
   sed -i '' "s/^example-user/$(whoami)/" /tmp/dns-recovery.sudoers
   ```

2. 配置前にローカルコピーの構文を検査する。

   ```bash
   sudo visudo -cf /tmp/dns-recovery.sudoers
   ```

3. 検査が通った場合だけ配置する。

   ```bash
   sudo install -o root -g wheel -m 0440 /tmp/dns-recovery.sudoers /etc/sudoers.d/dns-recovery
   ```

4. 設置後、内容に自分のユーザー名だけが入っていることを確認し、一時ファイルを消す。

   ```bash
   sudo cat /etc/sudoers.d/dns-recovery
   rm /tmp/dns-recovery.sudoers
   ```

未設置の間は自動復旧コマンドが `sudo: a password is required` 等で失敗し、管理チャンネルへ通知される。設置後のlistener再起動は不要。

## 取り逃しメンションの再回収

`data/listener.timestamp` はcatchupが完走した時刻を表す。過去へ遡って再回収したい場合は、回収開始時刻（epoch秒）へ書き換えてlistenerを再起動する。返信済み・承認登録済みのメンションはスキップされる。
