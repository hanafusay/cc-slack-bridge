# ADR-008: 許可リストアーキテクチャ

## ステータス

採用 (2026-05-09)

## コンテキスト

cc-slack-bridge のメンション応答ロジックは長らく単一ユーザー（担当者 = `AUTHORIZED_USER`）前提で書かれていた。担当者以外がメンションすると承認フロー（[03_approval-flow](../requirements/03_approval-flow.md)）に乗り、担当者の承認を経て初めて応答する。

複数の信頼ユーザー（product stakeholders 等）にもアシスタントを直接使ってもらいたいが、全員に承認フローを敷くのは過剰、かといって全社開放はコスト・誤爆リスクが高すぎる。中間策として「許可リスト方式」が必要。

類似のBot運用ではメールアドレスベースの許可リストが使われることがあるが、ここではSlackイベントから直接得られる識別子を優先する。

## 決定

以下のアーキテクチャを採用する:

1. **永続化先: `allowlist.json` 独立ファイル**。実ファイルは `.gitignore` 対象で、Gitには `allowlist.example.json` のみを置く
2. **判定子: Slack User ID をプライマリ**（`email`、`name` も併記して可読性確保）
3. **listener は読み込み専用、編集は Claude Code（スキル）が独占**
4. **編集権限は `AUTHORIZED_USER` のみ**。スキルが指示元の Slack User ID で判定
5. **リロード方式は listener 再起動**（ホットリロードしない）

## 理由

### `schedule-config.json` に同居させない

`schedule-config.json` は launchd plist 生成のソースであり、`make setup-launchd` で頻繁に再生成される。許可リストを同居させると、編集ミスが他の設定を巻き込む。許可リストは独立ファイルとして分離し、責務を切り離す。

### Slack User ID をプライマリにする

`message.user` は Slack イベントから直接取れる。メールアドレス判定には `users.info` API 呼び出しが必要で遅い。User ID で判定すれば listener は同期的に判定できる。`email` と `name` は人間がファイルを読むときの可読性のために併記する。

### listener は読み込み専用

書き込みを Claude Code が独占するため、ファイルロックや排他制御が不要。listener 側のコードを「判定だけ」に絞り、薄く・テストしやすく保つ。書き込みロジック（追加・削除・バリデーション・自己ロックアウト防止）はスキル側に集中させる。

### 編集を Claude Code に任せる

- 自然言語の柔軟性が活きる（「<@U…> を追加して」「○○さんを外して」等）
- パターンマッチを listener に実装すると、表現バリエーションを網羅するのが大変
- スキル定義（`.claude/skills/allowlist/SKILL.md`）として手順を文書化することで、リポ所有者でなくても編集ロジックを把握・改善できる
- 編集権限のチェック・確認返信もスキル側で自然に書ける

### ホットリロードではなく再起動方式

- `fs.watch` は OS によって挙動が違う。debounce や mtime 比較も必要で、実装コストが高い
- listener は launchd の `KeepAlive` で監視されており、`launchctl kickstart -k` で安全に再起動できる（数秒以内に復帰）
- 再起動時のミッシング検知は既存の `catchupMissedMentions()` がカバーする

## トレードオフ

- ✅ listener 側のコード変更は最小（`AUTHORIZED_USER === user` を `isAllowlisted(user)` に置換するだけ）
- ✅ 書き込み責務が分離され、ファイルロック不要
- ✅ 編集ロジックを自然言語で柔軟に拡張可能
- ⚠️ ファイル手動編集の場合は listener 再起動が必要（運用上の手間 < 実装の単純さを優先）
- ⚠️ Claude Code の起動オーバーヘッドが編集のたびに発生するが、編集頻度が低いので無視できる

## 関連要求

- [docs/requirements/10_allowlist.md](../requirements/10_allowlist.md) — 許可リスト機能の要求
- [docs/requirements/03_approval-flow.md](../requirements/03_approval-flow.md) — 許可リスト外の挙動（変更なし）
