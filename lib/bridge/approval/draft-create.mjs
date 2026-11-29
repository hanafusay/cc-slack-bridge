/**
 * lib/bridge/approval/draft-create.mjs — 下書き生成ボタンハンドラ
 *
 * 要求: 09_draft-creation
 */

import { updateMessage } from '../slack/slack-notify.mjs';
import { resolveWorkspaceForExecution } from '../../config/workspace-config.mjs';
import { updateButtonState } from '../slack/block-kit.mjs';
import { getWorkspaceRuntimeConfig } from '../../config/config.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { isAllowlisted } from '../../config/allowlist.mjs';

const logger = createLogger('handler-draft');

/**
 * Bolt app にdraft_createアクションハンドラを登録する。
 */
export function registerDraftCreateAction(app, { executeAndReply, engineExecutionOptions }) {
  app.action('draft_create', async ({ ack, body }) => {
    await ack();
    if (!isAllowlisted(body.user?.id)) return;

    const value = body.actions[0].value; // "C0EXAMPLE01:1700000000.000001"
    const [channelId, threadTs] = value.split(':');
    const triggerChannel = body.channel.id;
    const triggerTs = body.message.ts;

    logger.info('draft_create button pressed', { channelId, threadTs, user: body.user.id });

    // ボタンを「⏳ 生成中...」に更新
    try {
      await updateMessage(triggerChannel, triggerTs, null, {
        blocks: updateButtonState(body.message.blocks, value, '⏳ 生成中...'),
      });
    } catch (err) {
      logger.warn('Failed to update button state to generating', { error: err.message });
    }

    try {
      const runtime = getWorkspaceRuntimeConfig();
      const workspace = resolveWorkspaceForExecution({ normalizedConfig: runtime });
      await executeAndReply({
        prompt: `以下のSlackスレッドに対する利用者本人名義の返信下書きを作成してください。\n\nチャンネル: ${channelId}\nスレッド: ${threadTs}\n\n利用可能なSlackツールでスレッド全文を確認し、workspaceの指示と資料に従って返信本文だけを作成してください。Slackへの投稿や外部サービスの変更は行わず、完成した下書きを実行結果として返してください。`,
        channel: triggerChannel,
        threadTs: triggerTs,
        origin: 'button:draft_create',
        workspaceId: workspace.workspaceId,
        cwd: workspace.cwd,
        permissionMode: 'bypassPermissions',
        ...engineExecutionOptions(runtime.enginePolicy),
        logger: createLogger('listener-draft'),
      });

      // ボタンを「✅ 下書き済み」に更新
      try {
        await updateMessage(triggerChannel, triggerTs, null, {
          blocks: updateButtonState(body.message.blocks, value, '✅ 下書き済み'),
        });
      } catch {
        // executeAndReply がメッセージ形式を変更している場合は無視
      }
    } catch (err) {
      logger.error('draft_create execution failed', { error: err.message, stack: err.stack });
      try {
        await updateMessage(triggerChannel, triggerTs, null, {
          blocks: updateButtonState(body.message.blocks, value, '❌ エラー'),
        });
      } catch {
        // best effort
      }
    }
  });
}
