/**
 * lib/bridge/slack/reply-poster.mjs — チャンネル参加リトライ付き投稿
 *
 * Block Kit投稿時に bot がチャンネル未参加の場合、
 * 自動的に join してリトライする。
 * lib/bridge/approval/approval-actions.mjs の assistant_approve / assistant_send で使用。
 */

import { postBlockKit, joinPublicChannel, updateMessage } from './slack-notify.mjs';
import { replaceActionsWithText } from './block-kit.mjs';
import { createLogger } from '../../shared/logger.mjs';

const logger = createLogger('reply-poster');

/**
 * @param {Object} opts
 * @param {string} opts.channel - 投稿先チャンネルID
 * @param {Array} opts.blocks - Block Kit blocks
 * @param {string} opts.fallbackText - フォールバックテキスト
 * @param {string} [opts.failureText] - チャンネル参加失敗時のprofile由来文言
 * @param {string} [opts.threadTs] - スレッドTS
 * @param {Object} [opts.failureContext] - 失敗時のトリガーメッセージ更新用
 * @returns {Promise<boolean>} 投稿成功なら true
 */
export async function postReplyWithRetry({
  channel,
  blocks,
  fallbackText,
  threadTs,
  failureContext,
  failureText = '⚠️ チャンネルに参加できませんでした。',
}) {
  try {
    await postBlockKit(channel, blocks, fallbackText, { thread_ts: threadTs });
    return true;
  } catch (postErr) {
    if (postErr?.code === 'not_in_channel') {
      try {
        await joinPublicChannel(channel);
        logger.info('Joined channel for reply', { channel });
        await postBlockKit(channel, blocks, fallbackText, { thread_ts: threadTs });
        return true;
      } catch (joinErr) {
        logger.error('Failed to join and reply', { channel, error: joinErr?.code || joinErr.message });
        if (failureContext) {
          try {
            const failBlocks = replaceActionsWithText(failureContext.originalBlocks, failureText);
            await updateMessage(failureContext.triggerChannel, failureContext.triggerTs, null, { blocks: failBlocks });
          } catch { /* best effort */ }
        }
        return false;
      }
    }
    throw postErr;
  }
}
