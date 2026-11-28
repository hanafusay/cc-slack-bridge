/**
 * lib/bridge/conversation/message-context.mjs — メッセージコンテキストの構築
 *
 * メンションテキスト + attachments + files + SlackURL を結合する共通処理。
 * message.mjs（直接応答・指示返信）と approval.mjs（assistant_approve）で使用。
 */

import { extractAttachments, resolveSlackUrls } from './message-parser.mjs';
import { extractFiles } from './file-extractor.mjs';

/**
 * @param {Object} opts
 * @param {string} opts.mentionContent - メンションテキスト
 * @param {Object} opts.originalMessage - Slack メッセージオブジェクト
 * @returns {Promise<string>} 結合されたコンテキスト文字列
 */
export async function buildMessageContent({ mentionContent, originalMessage }) {
  const attachmentContext = extractAttachments(originalMessage.attachments);
  const fileContext = await extractFiles(originalMessage.files);
  const slackUrlContext = await resolveSlackUrls(mentionContent);
  return mentionContent + attachmentContext + fileContext + slackUrlContext;
}
