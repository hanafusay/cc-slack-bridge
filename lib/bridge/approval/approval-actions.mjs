/**
 * lib/bridge/approval/approval-actions.mjs — 承認/却下ボタンハンドラ
 *
 * 要求: 03_approval-flow
 */

import { updateMessage, postMessage, addReaction } from '../slack/slack-notify.mjs';
import { getPendingApproval, updateApprovalState } from './approval-store.mjs';
import { formatFinalBlocks } from '../slack/message-formatter.mjs';
import { replaceActionsWithText } from '../slack/block-kit.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { withApprovalContext } from './approval-middleware.mjs';
import { postReplyWithRetry } from '../slack/reply-poster.mjs';
import { restoreBotProfileSnapshot } from '../../config/bot-profile.mjs';

const logger = createLogger('handler-approval');

async function restoreActionBotProfile(pending, triggerChannel, triggerTs) {
  try {
    return restoreBotProfileSnapshot(pending?.botProfileSnapshot);
  } catch (error) {
    logger.error('Bot profile could not be loaded', {
      profileId: pending?.botProfileSnapshot?.profile?.id,
      error: error.message,
    });
    try { await addReaction(triggerChannel, triggerTs, 'warning'); } catch {}
    try {
      await postMessage(triggerChannel, '⚠️ Botの設定を読み込めません。管理者に連絡してください。', {
        thread_ts: triggerTs,
      });
    } catch (notifyError) {
      logger.warn('Failed to notify bot profile configuration error', { error: notifyError.message });
    }
    return null;
  }
}

/**
 * Bolt app に承認/却下アクションハンドラを登録する。
 */
export function registerApprovalActions(app, { buildMessageContent, buildFullPrompt, executeInThread }) {
  // --- assistant_approve ---
  app.action('assistant_approve', withApprovalContext('approve', async ({ body, approvalId, pending, triggerChannel, triggerTs }) => {
    const botProfile = await restoreActionBotProfile(pending, triggerChannel, triggerTs);
    if (!botProfile) return;

    const approval = botProfile.profile.approval;
    try {
      const updatedBlocks = replaceActionsWithText(body.message.blocks, approval.runningText);
      await updateMessage(triggerChannel, triggerTs, null, { blocks: updatedBlocks });
    } catch (err) {
      logger.warn('Failed to update approval button state', { error: err.message });
    }

    logger.info('Bot approval granted', { approvalId, approvedBy: body.user.id, profileId: botProfile.profile.id });

    try {
      const { originalChannel, originalThreadTs, originalUserName, mentionContent, originalMessage } = pending;

      const content = await buildMessageContent({ mentionContent, originalMessage });

      const prompt = await buildFullPrompt({
        content,
        channel: originalChannel,
        userName: originalUserName,
        userId: pending.originalUser,
        threadTs: originalMessage.thread_ts || undefined,
        triggerTs: originalMessage.ts || undefined,
        botProfile,
      });

      // Claude Codeで返信テキストを生成（#bot-mentionsスレッドに進捗表示）
      const { result, durationMs, cost } = await executeInThread({
        prompt,
        channel: triggerChannel,
        threadTs: triggerTs,
        loggerName: 'listener-assistant',
        botProfile,
        workspaceId: pending.executionSnapshot?.workspaceId,
        cwd: pending.executionSnapshot?.cwd,
        enginePolicy: pending.executionSnapshot?.enginePolicy,
      });

      // 生成テキストをbot投稿で元スレッドに返信（フッター付きBlock Kit形式）
      const replyTextRaw = result?.result || approval.replyUnavailableText;
      const blocks = formatFinalBlocks({
        messages: [replyTextRaw],
        toolCount: result?.numTurns || 0,
        durationMs: durationMs || 0,
        cost: cost || 0,
      });

      const posted = await postReplyWithRetry({
        channel: originalChannel,
        blocks,
        fallbackText: replyTextRaw.slice(0, 200),
        threadTs: originalThreadTs,
        failureText: approval.channelJoinFailureText,
        failureContext: { triggerChannel, triggerTs, originalBlocks: body.message.blocks },
      });
      if (!posted) return;

      logger.info('Bot reply posted', { originalChannel, originalThreadTs, textLength: replyTextRaw.length, profileId: botProfile.profile.id });

      // 承認メッセージを更新
      try {
        const updatedBlocks = replaceActionsWithText(body.message.blocks, approval.completedText);
        await updateMessage(triggerChannel, triggerTs, null, { blocks: updatedBlocks });
      } catch {
        // executeAndReply may have modified the message
      }

      // 成功時は completed 状態に変更（deleteするとcatchupで再検知→二重応答が発生する）
      updateApprovalState(approvalId, 'completed');
    } catch (err) {
      logger.error('Bot response failed', { error: err.message, stack: err.stack, approvalId, profileId: botProfile.profile.id });
      // deletePendingApproval は呼ばない → リトライ可能
    }
  }));

  // --- assistant_reject ---
  app.action('assistant_reject', withApprovalContext('reject', { requireApproval: false }, async ({ body, approvalId, triggerChannel, triggerTs }) => {
    const pending = getPendingApproval(approvalId);
    if (!pending) {
      await updateMessage(triggerChannel, triggerTs, '⏰ この承認リクエストは期限切れです。');
      return;
    }
    const botProfile = await restoreActionBotProfile(pending, triggerChannel, triggerTs);
    if (!botProfile) return;
    const approval = botProfile.profile.approval;
    logger.info('Bot approval rejected', { approvalId, rejectedBy: body.user.id, profileId: botProfile.profile.id });

    // 元メッセージにだめスタンプを付ける
    if (pending?.originalChannel && pending?.originalMessage?.ts) {
      try {
        await addReaction(pending.originalChannel, pending.originalMessage.ts, 'no_entry_sign');
      } catch (err) {
        logger.warn('Failed to add reject reaction', { error: err.message });
      }
    }

    // 元スレッドには何も投稿しない（沈黙が正解）
    try {
      const updatedBlocks = replaceActionsWithText(body.message.blocks, approval.rejectedText);
      await updateMessage(triggerChannel, triggerTs, null, { blocks: updatedBlocks });
    } catch {
      // best effort
    }

    // 修正: deleteではなくrejected状態に変更。deleteするとcatchupで再検知→重複通知が発生する。
    // 24h TTLで自動クリーンアップされる。
    updateApprovalState(approvalId, 'rejected');
  }));

  // --- assistant_instruct: 指示付き返信モード ---
  app.action('assistant_instruct', withApprovalContext('instruct', async ({ body, approvalId, pending, triggerChannel, triggerTs }) => {
    const botProfile = await restoreActionBotProfile(pending, triggerChannel, triggerTs);
    if (!botProfile) return;
    const approval = botProfile.profile.approval;
    // 状態を awaiting_instruction に変更し、通知メッセージのtsを保存
    updateApprovalState(approvalId, 'awaiting_instruction', { notifyTs: triggerTs });

    // ボタンを更新
    try {
      const updatedBlocks = replaceActionsWithText(body.message.blocks, approval.instructionStateText);
      await updateMessage(triggerChannel, triggerTs, null, { blocks: updatedBlocks });
    } catch (err) {
      logger.warn('Failed to update instruct button state', { error: err.message });
    }

    // スレッドに指示を求めるメッセージを投稿
    await postMessage(triggerChannel, approval.instructionPromptText, { thread_ts: triggerTs });

    logger.info('Bot instruction mode activated', { approvalId, profileId: botProfile.profile.id });
  }));

  // --- assistant_send: プレビュー確認後に送信 ---
  app.action('assistant_send', withApprovalContext('send', async ({ body, approvalId, pending, triggerChannel, triggerTs }) => {
    const botProfile = await restoreActionBotProfile(pending, triggerChannel, triggerTs);
    if (!botProfile) return;
    const approval = botProfile.profile.approval;
    if (!pending.draftReply) {
      await updateMessage(triggerChannel, triggerTs, '⏰ この承認リクエストは期限切れです。');
      return;
    }

    const { originalChannel, originalThreadTs, draftReply } = pending;

    // 元チャンネルにbot投稿
    const blocks = formatFinalBlocks({
      messages: [draftReply],
      toolCount: pending.draftToolCount || 0,
      durationMs: pending.draftDurationMs || 0,
      cost: pending.draftCost || 0,
    });

    try {
      const posted = await postReplyWithRetry({
        channel: originalChannel,
        blocks,
        fallbackText: draftReply.slice(0, 200),
        threadTs: originalThreadTs,
        failureText: approval.channelJoinFailureText,
        failureContext: { triggerChannel, triggerTs, originalBlocks: body.message.blocks },
      });
      if (!posted) return;

      logger.info('Bot instructed reply sent', { originalChannel, originalThreadTs, textLength: draftReply.length, profileId: botProfile.profile.id });

      // 確認ボタンを更新
      try {
        const updatedBlocks = replaceActionsWithText(body.message.blocks, approval.sentText);
        await updateMessage(triggerChannel, triggerTs, null, { blocks: updatedBlocks });
      } catch { /* best effort */ }

      // 元の通知メッセージも更新
      if (pending.notifyTs) {
        try {
          await updateMessage(triggerChannel, pending.notifyTs, approval.instructionCompletedText);
        } catch { /* best effort */ }
      }

      updateApprovalState(approvalId, 'completed');
    } catch (err) {
      logger.error('Bot send failed', { error: err.message, stack: err.stack, approvalId, profileId: botProfile.profile.id });
      // 状態を変えない → リトライ可能
    }
  }));

  // --- assistant_redo: やりなおし → 再度指示待ちに戻す ---
  app.action('assistant_redo', withApprovalContext('redo', async ({ body, approvalId, pending, triggerChannel, triggerTs }) => {
    const botProfile = await restoreActionBotProfile(pending, triggerChannel, triggerTs);
    if (!botProfile) return;
    const approval = botProfile.profile.approval;
    // 状態を awaiting_instruction に戻す
    updateApprovalState(approvalId, 'awaiting_instruction', { draftReply: null });

    // 確認ボタンを更新
    try {
      const updatedBlocks = replaceActionsWithText(body.message.blocks, approval.redoText);
      await updateMessage(triggerChannel, triggerTs, null, { blocks: updatedBlocks });
    } catch { /* best effort */ }

    // スレッドに再度指示を求めるメッセージを投稿
    await postMessage(triggerChannel, approval.redoPromptText, { thread_ts: pending.notifyTs || triggerTs });

    logger.info('Bot redo requested', { approvalId, profileId: botProfile.profile.id });
  }));

  // --- assistant_cancel: 指示モードをキャンセル ---
  app.action('assistant_cancel', withApprovalContext('cancel', { requireApproval: false }, async ({ body, approvalId, triggerChannel, triggerTs }) => {
    const pending = getPendingApproval(approvalId);
    if (!pending) {
      await updateMessage(triggerChannel, triggerTs, '⏰ この承認リクエストは期限切れです。');
      return;
    }
    const botProfile = await restoreActionBotProfile(pending, triggerChannel, triggerTs);
    if (!botProfile) return;
    const approval = botProfile.profile.approval;
    // 確認ボタンを更新
    try {
      const updatedBlocks = replaceActionsWithText(body.message.blocks, approval.cancelText);
      await updateMessage(triggerChannel, triggerTs, null, { blocks: updatedBlocks });
    } catch { /* best effort */ }

    // 元の通知メッセージも更新
    if (pending?.notifyTs) {
      try {
        await updateMessage(triggerChannel, pending.notifyTs, approval.rejectedText);
      } catch { /* best effort */ }
    }

    // 修正: deleteではなくrejected状態に変更（catchup再検知防止）
    updateApprovalState(approvalId, 'rejected');
    logger.info('Bot instruction cancelled', { approvalId, profileId: botProfile.profile.id });
  }));
}
