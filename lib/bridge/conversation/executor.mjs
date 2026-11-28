/**
 * executor.mjs — executeInThread: defaults適用+実行委譲
 *
 * prompt-builder.mjs にあったが、execute-and-reply.mjs への依存を
 * prompt構築から分離するために独立モジュール化。
 */

import { executeAndReply } from './execute-and-reply.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { defaults } from '../../config/config.mjs';

/**
 * Execute in thread with optional resume.
 * Common logic for message handler and approval handler.
 *
 * @param {Object} opts
 * @param {string} opts.prompt
 * @param {string} opts.channel
 * @param {string} opts.threadTs
 * @param {string} [opts.workspaceId] - 設定から解決済みのworkspace識別子
 * @param {string} [opts.cwd] - 設定から解決済みの作業directory
 * @param {object} [opts.enginePolicy] - 依頼開始時に固定したengine/model設定
 * @param {string} [opts.sessionId]
 * @param {string} [opts.lastProcessedTs] - 差分コンテキスト用: この ts 以降の新規メッセージのみ送信
 * @param {string} [opts.triggerTs] - 依頼者の元メッセージ ts（実行状態リアクションの対象）
 * @param {string} [opts.userId] - 依頼者の Slack User ID（ストリーミングの recipient_user_id に使う）
 * @param {AbortSignal} [opts.signal] - 割り込み用シグナル（abort で子プロセスを SIGTERM）
 * @param {boolean} [opts.requireSuccessfulDelivery=false] - 厳格な配送モードではagent成功と最終Slack送信を必須にする
 * @param {string} opts.loggerName
 * @param {object} opts.botProfile - 依頼単位で固定したprofile snapshot
 * @returns {Promise<{ sessionId: string, threadTs: string, result: object, cost: number, durationMs: number }>}
 */
export function currentEnginePolicy() {
  return {
    engine: defaults.engine || 'claude',
    claudeModel: defaults.claudeModel,
    listenerClaudeModel: defaults.listenerClaudeModel,
    codexModel: defaults.codexModel,
    codexReasoningEffort: defaults.codexReasoningEffort,
    streaming: defaults.streaming === true,
    timeoutMinutes: defaults.timeoutMinutes,
    maxTurns: defaults.maxTurns,
  };
}

export function engineExecutionOptions(policy) {
  return {
    claudeModel: policy.listenerClaudeModel || policy.claudeModel,
    engine: policy.engine,
    codexModel: policy.codexModel,
    codexReasoningEffort: policy.codexReasoningEffort,
    timeoutMinutes: policy.timeoutMinutes,
    maxTurns: policy.maxTurns,
  };
}

export async function executeInThread({ prompt, channel, threadTs, workspaceId, cwd = defaults.cwd, enginePolicy, sessionId, lastProcessedTs, triggerTs, userId, signal, requireSuccessfulDelivery = false, loggerName, botProfile }) {
  const policy = enginePolicy || currentEnginePolicy();
  return await executeAndReply({
    prompt,
    channel,
    threadTs,
    sessionId,
    origin: 'user',
    workspaceId,
    // 対話は他の実行を待たない。質問を続けて投げたとき、前の実行の後ろに
    // 並ばされない（判断の根拠は skill-runner.mjs の serialize のコメント）。
    serialize: false,
    cwd,
    permissionMode: 'bypassPermissions',
    // listener 経路（メンション・スレッド返信）だけ別モデルにできる。
    ...engineExecutionOptions(policy),
    // ストリーミングは recipient_user_id を明示できる対話経路だけに使う。
    // chat.startStream はチャンネル宛に recipient_user_id を要求する。新規依頼の受付時に
    // defaultsをsnapshot化するため、変更は次の依頼から反映される。
    streaming: policy.streaming === true && Boolean(userId),
    recipientUserId: userId,
    timeoutMinutes: policy.timeoutMinutes,
    maxTurns: policy.maxTurns,
    disableAutoMemory: false, // listener needs memory for conversational context
    requireSuccessfulDelivery,
    lastProcessedTs,
    triggerTs,
    signal,
    botProfile,
    logger: createLogger(loggerName),
  });
}
