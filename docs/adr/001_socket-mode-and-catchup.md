# ADR-001: Socket Mode + リスナー内ポーリングによるcatchup

## ステータス

採用済み

## コンテキスト

個人macで常駐させるSlack botに、リアルタイム受信とスリープ復帰後の取りこぼし補完の両方が必要。

## 決定

- **Socket Mode**を採用（Webhook URLの公開が不要）
- スリープ復帰後の取りこぼし補完は**独立launchdジョブではなく、リスナー内の`setInterval`ポーリング**で実現

## 理由

### Socket Mode

- 個人macで動かすため、固定URLの公開・管理が不要なSocket Modeが適切
- WebSocket接続のため、スリープ中に接続が切れるリスクはあるが、catchupで補完する

### リスナー内ポーリング（vs 独立launchdジョブ）

- `setInterval` はスリープ復帰後に即発火する（launchdの定期ジョブはスリープ中のスケジュールをスキップする可能性がある）
- `search.messages`（HTTP API）はWebSocketが死んでいても動く（別接続）
- 既存リスナープロセスに追加するだけで済む（新規スクリプト・plist不要）

### WebSocketヘルスチェック

- ポーリング時に`auth.test`（HTTP API）でWebSocket接続の健全性を確認
- 失敗時は`process.exit(1)`でlaunchdに再起動させる → 新しいWebSocket確立 + 起動時catchup
- 成功時でもWebSocketが壊れている場合があるが、5分ごとのHTTPポーリングで拾い続ける

## トレードオフ

- ポーリング間隔（5分）はリアルタイム性とAPI負荷のトレードオフ
- WebSocketが壊れたまま延命するケースがあり得る（auth.testは成功するがWebSocketは死んでいる場合）

## 関連要求

- [01_overview.md](../requirements/01_overview.md)
- [05_catchup.md](../requirements/05_catchup.md)
