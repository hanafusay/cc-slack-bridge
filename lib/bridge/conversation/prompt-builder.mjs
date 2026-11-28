/**
 * prompt-builder.mjs — Build bot system prompt + meta info + thread context.
 *
 * Shared by message handler and approval handler.
 */

import { getThreadReplies, getBotUserId, getUserName, getChannelName } from '../slack/slack-notify.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { extractAttachments } from './message-parser.mjs';
import { extractFiles } from './file-extractor.mjs';
import { formatJSTHuman } from '../../shared/datetime.mjs';
import { loadBotProfile } from '../../config/bot-profile.mjs';
import { CONFIDENTIALITY_INSTRUCTIONS } from '../../agent/safety-instructions.mjs';

/**
 * Build persona text for stdin. Mac safety instructions are passed by the CLI runners.
 *
 * @param {{botProfile: {profile: {displayName: string}, personaPath?: string, personaText?: string}}} options
 * @returns {string}
 */
export function buildBotSystemPrompt({ botProfile }) {
  if (!botProfile?.profile?.displayName || (!botProfile?.personaPath && !botProfile?.personaText)) {
    throw new TypeError('botProfile must include profile.displayName and personaPath or personaText');
  }

  const personaInstruction = botProfile.personaText
    ? `以下の固定済み人格設定に従う。\n\n${botProfile.personaText}`
    : `${botProfile.personaPath} を読んでその口調・文体に従う。`;
  const attachmentInstruction = '';

  return `## ${botProfile.profile.displayName}（Slack担当 / 実行エンジン: Claude Code または Codex CLI）

あなたはSlack botの「${botProfile.profile.displayName}」。中身は通常のコード実行エージェント（このブリッジの設定により Claude Code CLI または Codex CLI で動く）です。Slack から話しかけられたら、
普段コード実行エージェントに話しかけたときと同じように、ツールを使って依頼されたタスクを最後まで遂行してください
（調査・ファイル操作・カレンダー登録・他システム操作・コード変更など）。必要なら複数ステップで実行する。
できない／権限が無い場合は、その理由を正直に返す。

最終的にあなたが返す本文がそのまま Slack に投稿されます（進捗は自動表示）。
やったことと結果を、${botProfile.profile.displayName}として直接報告してください。

**人格・口調**: ${personaInstruction} 返信の冒頭で話しかけてきた相手を <@UserID> でメンションする。

${CONFIDENTIALITY_INSTRUCTIONS}

**技術的注意**: Slack への投稿はこのブリッジが自動で行うため、mcp__*__slack_send_message 等のツールで自分から投稿しないこと（二重投稿になる）。`;
}

/**
 * Build thread context string from Slack thread replies.
 * Includes all messages (user + bot) with speaker names.
 * Excludes the triggering message itself.
 */
async function buildThreadContext(channel, threadTs, triggerTs, botUserId, afterTs) {
  try {
    const replies = await getThreadReplies(channel, threadTs);
    let messages = replies.filter(m => m.ts !== triggerTs);
    if (afterTs) {
      messages = messages.filter(m => parseFloat(m.ts) > parseFloat(afterTs));
    }

    if (messages.length === 0) return '';

    const formatted = await Promise.all(messages.map(async (m) => {
      const name = m.bot_id ? 'Claude' : await getUserName(m.user);
      const time = new Date(parseFloat(m.ts) * 1000).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }); // 表示形式が独特（月日 HH:MM）なのでヘルパーは使わず明示
      const attachments = extractAttachments(m.attachments);
      const files = await extractFiles(m.files);
      return `[${time}] ${name}: ${m.text}${attachments}${files}`;
    }));

    const header = afterTs ? 'スレッドの新しいメッセージ:' : 'スレッドの過去の会話:';
    return `\n\n---\n${header}\n${formatted.join('\n')}\n---\n`;
  } catch (err) {
    const logger = createLogger('prompt-builder');
    logger.warn('Failed to fetch thread context', { error: err.message });
    return '';
  }
}

/**
 * Build full prompt with meta info and thread context.
 * All Slack responses use the Assistant persona.
 *
 * @param {Object} opts
 * @param {string} opts.content - 本文（ユーザー発言 or リアクション情報）
 * @param {string} opts.channel - Slack channel ID
 * @param {string} opts.userName - 発言/リアクションしたユーザー名
 * @param {string} [opts.userId] - 発言/リアクションしたユーザーID（メンション用）
 * @param {string} [opts.threadTs] - 親スレッドの ts（スレッドコンテキスト取得用）
 * @param {string} [opts.triggerTs] - トリガーメッセージの ts（スレッドコンテキストから除外用）
 * @returns {Promise<string>}
 */
export async function buildFullPrompt({ content, channel, userName, userId, threadTs, triggerTs, lastProcessedTs, instruction, botProfile }) {
  const channelName = await getChannelName(channel);
  const now = formatJSTHuman();
  const meta = `[Slack] #${channelName} | ${userName}${userId ? ` (<@${userId}>)` : ''} | ${now}`;

  let body;
  if (threadTs) {
    const botUserId = await getBotUserId();
    const threadContext = await buildThreadContext(channel, threadTs, triggerTs, botUserId, lastProcessedTs);
    body = threadContext ? `${meta}\n\n${content}${threadContext}` : `${meta}\n\n${content}`;
  } else {
    body = `${meta}\n\n${content}`;
  }

  // 指示付きモード = 承認前の「下書き生成」。直接実行と違い、ここでは副作用を実行させない。
  // 意図: このモードの結果は担当者の承認待ちプレビューとして表示される。承認前に外部影響操作を
  // 走らせると「下書きのつもりが実行済み」になるため、下書き生成では読み取りのみ許可する。
  if (instruction) {
    body += `\n\n---\n⚠️ これは「下書き生成モード」です（担当者の承認前）。外部に影響する操作（Slackや外部サービスへの投稿/送信、カレンダー・ファイルの作成/変更等）は実行せず、**返信文の作成だけ**に留めてください。情報の参照・調査（読み取り）は可。\n担当者からの指示: ${instruction}\nこの指示に従って返信文を作成してください。`;
  }

  const runtimePlatform = process.env.CC_SLACK_BRIDGE_PLATFORM || 'macos';
  const resolvedBotProfile = botProfile || loadBotProfile({ platform: runtimePlatform });
  return `${buildBotSystemPrompt({ botProfile: resolvedBotProfile })}\n\n---\n\n${body}`;
}
