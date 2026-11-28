/**
 * message-parser.mjs — Slack message parsing utilities.
 *
 * extractAttachments / parseMention は pure functions。
 * resolveSlackUrls は Slack API 呼び出しを含む async 関数。
 */

import { fetchMessage, getUserName } from '../slack/slack-notify.mjs';

/**
 * Check if message mentions the bot. Strip mention text for prompt.
 * @param {string} text - Raw message text
 * @param {string} botUserId - Bot's Slack user ID
 * @returns {{ mentioned: boolean, cleanText: string }}
 */
export function parseMention(text, botUserId) {
  const mentionPattern = new RegExp(`<@${botUserId}>`, 'g');
  const mentioned = mentionPattern.test(text);
  const cleanText = text.replace(mentionPattern, '').trim();
  return { mentioned, cleanText };
}

/**
 * Extract readable content from message attachments.
 * Slack の転送メッセージ（unfurl）や共有メッセージは text ではなく
 * attachments に格納される。これをプロンプトに含めないと情報が欠落する。
 * @param {Array} attachments - Slack message attachments array
 * @returns {string}
 */
export function extractAttachments(attachments) {
  if (!attachments || attachments.length === 0) return '';

  const parts = attachments.map((att, i) => {
    const lines = [];
    if (att.author_name) lines.push(`From: ${att.author_name}`);
    if (att.title) lines.push(`Title: ${att.title}`);
    // fallback は unfurl されたメッセージの全文テキストを含む
    if (att.text) {
      lines.push(att.text);
    } else if (att.fallback) {
      lines.push(att.fallback);
    }
    if (att.original_url) lines.push(`URL: ${att.original_url}`);
    return lines.join('\n');
  }).filter(Boolean);

  if (parts.length === 0) return '';
  return `\n\n---\n添付・転送メッセージ:\n${parts.join('\n\n')}\n---`;
}

/**
 * テキスト中の Slack メッセージ URL を検出し、リンク先のメッセージ本文を取得して
 * コンテキスト文字列として返す。
 *
 * 対応フォーマット:
 *   <https://example.slack.com/archives/CXXX/pYYYYYYYYYYYYYYYY>
 *   <https://example.slack.com/archives/CXXX/pYYYYYYYYYYYYYYYY?thread_ts=...&cid=...>
 *
 * タイムスタンプ変換: URL の p1234567890123456 → API の "1234567890.123456"
 *   （先頭の p を除去し、下6桁の前にドットを挿入）
 *
 * エラー時（チャンネルにアクセス不可等）はその URL を無視し、他の解決に影響しない。
 * 全て失敗した場合は空文字を返す。
 *
 * @param {string} text - Slack message text
 * @returns {Promise<string>} 解決されたメッセージのコンテキスト文字列（空文字の場合あり）
 */
export async function resolveSlackUrls(text) {
  if (!text) return '';

  // Slack の自動リンク記法: <URL> or <URL|label>
  const urlPattern = /<(https:\/\/[a-z0-9-]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d+)(?:\?([^>|]*))?)(?:\|[^>]*)?>/g;
  const matches = [];
  let match;
  while ((match = urlPattern.exec(text)) !== null) {
    const fullUrl = match[1];
    const channelId = match[2];
    const rawTs = match[3]; // e.g. "1234567890123456"
    const queryString = match[4] || '';

    // p1234567890123456 → "1234567890.123456"
    const ts = rawTs.length > 6
      ? rawTs.slice(0, rawTs.length - 6) + '.' + rawTs.slice(rawTs.length - 6)
      : rawTs;

    // thread_ts をクエリパラメータから抽出
    let threadTs = null;
    if (queryString) {
      const params = new URLSearchParams(queryString);
      threadTs = params.get('thread_ts') || null;
    }

    matches.push({ fullUrl, channelId, ts, threadTs });
  }

  if (matches.length === 0) return '';

  const resolved = await Promise.all(matches.map(async ({ fullUrl, channelId, ts, threadTs }) => {
    try {
      const msg = await fetchMessage(channelId, ts, threadTs);
      if (!msg) return null;

      const lines = [];
      const userName = msg.user ? await getUserName(msg.user) : (msg.username || 'unknown');
      lines.push(`From: ${userName}`);

      if (msg.text) lines.push(msg.text);

      // 添付コンテンツも含める
      if (msg.attachments && msg.attachments.length > 0) {
        const attText = extractAttachments(msg.attachments);
        if (attText) lines.push(attText.trim());
      }

      lines.push(`Source: ${fullUrl}`);
      return lines.join('\n');
    } catch {
      return null;
    }
  }));

  const parts = resolved.filter(Boolean);
  if (parts.length === 0) return '';
  return `\n\n---\nリンク先メッセージ:\n${parts.join('\n\n')}\n---`;
}
