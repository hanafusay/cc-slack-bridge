/**
 * lib/shared/datetime.mjs — 日時表示の JST 一元化
 *
 * 表示・ログ用の日時はすべてここを通す。プロセスの TZ 設定や
 * `new Date().toISOString()` の UTC 固定仕様に依存させない。
 *
 * 保存・比較用には `Date.now()` / Unix timestamp を直接使う（TZ 不問）。
 */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * JST タイムゾーン付き ISO 8601 文字列を返す（例: 2026-05-09T11:23:45+09:00）。
 * ログの `ts` フィールド・永続化レコードの `createdAt` 等、
 * 機械読みでもタイムゾーンが明示される必要がある用途に使う。
 *
 * @param {Date|number} [d=new Date()]
 * @returns {string}
 */
export function formatJSTIso(d = new Date()) {
  const date = typeof d === 'number' ? new Date(d) : d;
  const shifted = new Date(date.getTime() + JST_OFFSET_MS);
  return shifted.toISOString().replace(/Z$/, '+09:00');
}

/**
 * JST の YYYY-MM-DD 文字列を返す（例: 2026-05-09）。
 * 日付ベースのファイル名（ログローテーション等）用。
 *
 * @param {Date|number} [d=new Date()]
 * @returns {string}
 */
export function formatJSTDate(d = new Date()) {
  return formatJSTIso(d).slice(0, 10);
}

/**
 * 人間が読みやすい JST 日時文字列を返す（例: 2026/5/9 11:23:45）。
 * Slack プロンプト・通知メッセージ等の表示用。
 *
 * @param {Date|number} [d=new Date()]
 * @returns {string}
 */
export function formatJSTHuman(d = new Date()) {
  const date = typeof d === 'number' ? new Date(d) : d;
  return date.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
}
