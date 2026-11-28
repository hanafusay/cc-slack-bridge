/**
 * lib/bridge/approval/approval-middleware.mjs — 承認アクションの共通ミドルウェア
 *
 * 認可チェック + 承認レコード取得 + 期限切れチェック を共通化。
 * lib/bridge/approval/approval-actions.mjs の全6ボタンハンドラで使用。
 */

import { AUTHORIZED_USER } from '../../config/config.mjs';
import { getPendingApproval } from './approval-store.mjs';
import { updateMessage } from '../slack/slack-notify.mjs';
import { createLogger } from '../../shared/logger.mjs';

const logger = createLogger('approval-middleware');

/**
 * @param {string} actionLabel - アクション名（ログ用）
 * @param {Object|Function} opts - オプション or ハンドラ（2引数形式対応）
 * @param {boolean} [opts.requireApproval=true] - 承認レコードの取得・検証を行うか
 * @param {Function} handler - async (ctx) => void
 * @returns {Function} Bolt action handler
 */
export function withApprovalContext(actionLabel, opts, handler) {
  if (typeof opts === 'function') {
    handler = opts;
    opts = {};
  }
  const { requireApproval = true } = opts;

  return async ({ ack, body }) => {
    await ack();

    if (body.user.id !== AUTHORIZED_USER) {
      logger.warn(`Unauthorized ${actionLabel} attempt`, { user: body.user.id });
      return;
    }

    const approvalId = body.actions[0].value;
    const triggerChannel = body.channel.id;
    const triggerTs = body.message.ts;

    let pending = null;
    if (requireApproval) {
      pending = getPendingApproval(approvalId);
      if (!pending) {
        await updateMessage(triggerChannel, triggerTs, '⏰ この承認リクエストは期限切れです。');
        return;
      }
    }

    await handler({ body, approvalId, pending, triggerChannel, triggerTs });
  };
}
