/**
 * mention-notify.mjs — メンション通知ロジック
 *
 * 担当者以外のユーザーからのメンション（@アシスタント / @担当者）を検知し、
 * #bot-mentions に承認ボタン付き通知を送る。
 */

import { getUserName, getChannelName, postBlockKit } from '../slack/slack-notify.mjs';
import { savePendingApproval } from './approval-store.mjs';
import { buildApprovalBlocks } from '../slack/block-kit.mjs';
import { APPROVAL_CHANNEL, defaults } from '../../config/config.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { loadBotProfile, serializeBotProfileSnapshot } from '../../config/bot-profile.mjs';

const logger = createLogger('mention-notify');

function formatSlackTsForUrl(ts) {
  return ts.replace('.', '');
}

function buildMessageUrl(channel, messageTs, threadTs) {
  const baseUrl = `${(process.env.SLACK_WORKSPACE_URL || 'https://app.slack.com').replace(/\/$/, '')}/archives/${channel}/p${formatSlackTsForUrl(messageTs)}`;
  if (!threadTs || threadTs === messageTs) return baseUrl;
  return `${baseUrl}?thread_ts=${threadTs}&cid=${channel}`;
}

/**
 * 承認リクエストを #bot-mentions に送信する。
 *
 * @param {Object} opts
 * @param {Object} opts.message - Slackメッセージオブジェクト
 * @param {string} opts.channel - チャンネルID
 * @param {string} opts.mentionContent - 通知に表示する本文
 * @param {"assistant"|"owner"} opts.mentionType - メンション種別
 * @param {{profile: {displayName: string, notificationEmoji: string}}} [opts.botProfile] - 依頼単位の不変profile
 * @param {{workspaceId:string,cwd:string,enginePolicy:object}} [opts.executionSnapshot] - 受付時に固定した実行先
 */
export async function sendApprovalRequest({ message, channel, mentionContent, mentionType, botProfile, executionSnapshot }) {
  const requestBotProfile = botProfile || loadBotProfile({
    profileId: defaults.botProfile || undefined,
    platform: process.env.CC_SLACK_BRIDGE_PLATFORM || 'macos',
  });
  const userName = await getUserName(message.user);
  const channelName = await getChannelName(channel);
  const approvalId = `${channel}:${message.ts}`;
  const threadTs = message.thread_ts || message.ts;
  const messageUrl = buildMessageUrl(channel, message.ts, message.thread_ts);

  savePendingApproval(approvalId, {
    originalChannel: channel,
    originalThreadTs: threadTs,
    originalUser: message.user,
    originalUserName: userName,
    originalMessage: message,
    mentionContent,
    botProfileSnapshot: serializeBotProfileSnapshot(requestBotProfile),
    ...(executionSnapshot && { executionSnapshot }),
  });

  const emoji = mentionType === 'assistant' ? requestBotProfile.profile.notificationEmoji : '📣';
  const blocks = buildApprovalBlocks({
    emoji,
    userName,
    channelId: channel,
    channelName,
    mentionContent,
    messageUrl,
    approvalId,
    mentionType,
    botDisplayName: requestBotProfile.profile.displayName,
    approval: requestBotProfile.profile.approval,
  });

  const fallbackTarget = mentionType === 'assistant' ? requestBotProfile.profile.displayName : '担当者';
  await postBlockKit(APPROVAL_CHANNEL, blocks, `${userName} が${fallbackTarget}にメンションしました`, {});
  logger.info('Approval request sent', { user: message.user, userName, channel, approvalId, mentionType });
}
