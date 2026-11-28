/**
 * execute-and-reply.mjs — agent execution, session continuation, attachments, and final delivery.
 * Slack progress rendering itself lives in progress-reporters.mjs.
 */

import { runSkill } from '../../agent/skill-runner.mjs';
import { postMessage, replyInThread, addReaction, removeReaction } from '../slack/slack-notify.mjs';
import { saveThread, clearEngineSession } from './thread-store.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { formatJSTIso } from '../../shared/datetime.mjs';
import { loadBotProfile } from '../../config/bot-profile.mjs';
import { defaults } from '../../config/config.mjs';
import { WORKSPACE_WAITING_TEXT, readEffortLevel, isResumeError, pickThinking, createLegacyReporter, createStreamingReporter } from './progress-reporters.mjs';

/**
 * Execute a Claude Code prompt and post/update results in Slack.
 *
 * @param {Object} params
 * @param {string} params.prompt - Prompt to send to Claude Code
 * @param {string} params.channel - Slack channel ID
 * @param {string} [params.threadTs] - Thread to reply in (omit for new top-level post)
 * @param {string} [params.sessionId] - Resume existing Claude Code session
 * @param {string} [params.origin] - Origin label (e.g., "user", "button:draft_create")
 * @param {string} [params.cwd] - Working directory for Claude Code
 * @param {string} [params.permissionMode="bypassPermissions"] - CLI permission mode
 * @param {string} [params.claudeModel] - Claude model override
 * @param {string} [params.engine="claude"] - 実行エンジン: 'claude'（既定）| 'codex'
 * @param {string} [params.codexModel] - codex 用モデル（codex のみ）
 * @param {string} [params.codexReasoningEffort] - codex の model_reasoning_effort（codex のみ）
 * @param {boolean} [params.streaming=false] - Slack ストリーミング API を使う（threadTs 必須）
 * @param {string} [params.recipientUserId] - 依頼者の Slack User ID（チャンネルへのストリームで使用）
 * @param {string} [params.workspaceId] - 設定から解決済みでthreadへ固定するworkspace識別子
 * @param {boolean} [params.serialize=true] - 同じworkspaceの他の実行を待つか。falseなら待たずに並行して走る
 * @param {number} [params.timeoutMinutes=30]
 * @param {number} [params.maxTurns=80]
 * @param {boolean} [params.requireSuccessfulDelivery=false] - 厳格な配送モードではagent成功と最終Slack送信を必須にする
 * @param {{profile: object, personaPath: string}} [params.botProfile] - この依頼で固定したprofile snapshot
 * @param {import('../../shared/logger.mjs').Logger} [params.logger]
 * @returns {Promise<{ sessionId: string, threadTs: string, result: object, cost: number, durationMs: number }>}
 */
export async function executeAndReply({
  prompt,
  channel,
  threadTs,
  sessionId,
  origin = 'user',
  workspaceId,
  serialize = true,
  cwd,
  permissionMode = 'bypassPermissions',
  claudeModel,
  engine = 'claude',
  codexModel,
  codexReasoningEffort,
  streaming = false,
  recipientUserId,
  timeoutMinutes = 30,
  maxTurns = 80,
  requireSuccessfulDelivery = false,
  disableAutoMemory = false,
  lastProcessedTs,
  triggerTs,
  signal,
  streamFactory,
  botProfile,
  logger: externalLogger,
}) {
  const logger = externalLogger || createLogger('execute-and-reply');

  let requestBotProfile;
  try {
    requestBotProfile = botProfile || loadBotProfile({
      profileId: defaults.botProfile || undefined,
      platform: process.env.CC_SLACK_BRIDGE_PLATFORM || 'macos',
    });
  } catch (error) {
    logger.error('Bot profile could not be loaded', { error: error.message });
    if (triggerTs) {
      try { await addReaction(channel, triggerTs, 'warning'); } catch {}
    }
    try {
      const message = '⚠️ Botの設定を読み込めません。管理者に連絡してください。';
      if (threadTs) await replyInThread(channel, threadTs, message);
      else await postMessage(channel, message, triggerTs ? { thread_ts: triggerTs } : {});
    } catch (notifyError) {
      logger.warn('Failed to notify bot profile configuration error', { error: notifyError.message });
    }
    throw new Error('Bot profile configuration is unavailable');
  }

  // 依頼者の元メッセージ（triggerTs）に実行状態をリアクションで表示する（🤖受付→✅完了→⚠️エラー）。
  // 意図: 進捗は chat.update / ストリーミングのどちらでも Slack 通知を発火しないため、完了/エラーを
  // リアクションで依頼者の Activity フィードに載せる（参照: 返信を依頼者のActivityへ表示する要件）。triggerTs が無い
  // triggerTs が無い場合は対象外。リアクション操作の失敗で本体を止めない。
  async function setStatusReaction(name, removeName) {
    if (!triggerTs) return;
    if (removeName) {
      try { await removeReaction(channel, triggerTs, removeName); } catch {}
    }
    try {
      await addReaction(channel, triggerTs, name);
    } catch (e) {
      logger.warn('Failed to add status reaction', { name, error: e.message });
    }
  }

  const initialThinking = pickThinking(requestBotProfile);
  // 新規投稿はActivity通知を発火する一方、後続の chat.update は発火しない。
  // 投稿を増やさず、既存の1バブルを更新し続ける責務は維持する。
  const initialProgressText = initialThinking;

  // chat.startStream は thread_ts 必須。threadTs が無い経路は従来方式のまま。
  const useStreaming = Boolean(streaming && threadTs);
  let reporter;
  if (useStreaming) {
    try {
      reporter = await createStreamingReporter({ channel, threadTs, recipientUserId, initialThinking, botProfile: requestBotProfile, logger, streamFactory });
      logger.info('Using native streaming', { threadTs });
    } catch (e) {
      logger.warn('Failed to start stream, falling back to chat.update', { error: e.message });
      reporter = null;
    }
  }
  if (!reporter) {
    reporter = await createLegacyReporter({ channel, threadTs, initialThinking: initialProgressText, botProfile: requestBotProfile, logger });
  }
  const progressThreadTs = reporter.progressThreadTs;

  await setStatusReaction(requestBotProfile.profile.reactions.started);

  const fullMessages = []; // Full assistant text (for final Slack message)

  try {
    let effectiveSessionId = sessionId;
    let result;
    let attachments = [];

    // 意図: 同じworkspaceの実行は一件ずつしか進まない。先行実行が長いと、この依頼は最初の
    // 進捗文のまま何分も動かず、壊れたと誤解される。待ちが続くときだけスレッドへ1回知らせる。
    // 進捗バブルやストリームには触らず、別メッセージとして出す（表示処理へ干渉しないため）。
    let waitNoticeSent = false;
    const notifyWaiting = async () => {
      if (waitNoticeSent) return;
      waitNoticeSent = true;
      try {
        await replyInThread(channel, progressThreadTs, WORKSPACE_WAITING_TEXT);
      } catch (error) {
        logger.warn('Failed to post workspace waiting notice', { error: error.message });
      }
    };

    const runWithSession = async (sid) => {
      try {
        const attempt = await runSkill({
          prompt,
          workspaceId,
          serialize,
          executionKey: `${channel}:${progressThreadTs}`,
          cwd,
          permissionMode,
          claudeModel,
          engine,
          codexModel,
          codexReasoningEffort,
          timeoutMinutes,
          maxTurns,
          disableAutoMemory,
          sessionId: sid,
          signal,
          logger,
          onWaiting: notifyWaiting,
          onProgress: ({ text, toolCalls }) => {
            if (text && text.trim()) {
              fullMessages.length = 0;
              fullMessages.push(text.trim());
            }
            reporter.onProgress({ text, toolCalls });
          },
        });
        return {
          result: attempt,
          attachments: [],
        };
      } finally {
      }
    };

    ({ result, attachments } = await runWithSession(effectiveSessionId));

    // Auto-retry as new conversation if session resume failed
    if (effectiveSessionId && isResumeError(result)) {
      logger.warn('Session resume failed, retrying as new conversation', {
        errorDetail: result.errorDetail?.slice(0, 200),
      });
      if (threadTs) {
        await clearEngineSession(channel, threadTs, engine);
      }
      effectiveSessionId = undefined;
      fullMessages.length = 0;
      reporter.reset();
      ({ result, attachments } = await runWithSession(effectiveSessionId));
    }

    await reporter.settle();

    const metrics = {
      durationMs: result.durationMs,
      cost: result.cost,
      isError: result.isError,
      errorDetail: result.isError
        ? (result.result?.slice(0, 500) || result.errorDetail?.slice(0, 500) || result.subtype)
        : undefined,
      model: engine === 'codex' ? (result.model || codexModel) : claudeModel,
      effort: engine === 'codex' ? (result.effort || codexReasoningEffort) : readEffortLevel(),
      engine,
      rateLimits: result.rateLimits,
      sessionId: result.sessionId,
      cwd,
    };

    // Save thread mapping (include lastProcessedTs for differential context on next resume)
    const threadEntry = {
      origin,
      createdAt: formatJSTIso(),
      ...(workspaceId && { workspaceId }),
      sessions: {
        [engine]: {
          sessionId: result.sessionId,
          ...(lastProcessedTs && { lastProcessedTs }),
          updatedAt: formatJSTIso(),
        },
      },
    };
    // 添付が無い従来経路と、親threadTsが既に確定している添付経路は、
    // Slackへの表示失敗時にもsessionIdを残すため、表示より先に保存する。
    // 保存できないと次のターンも新規セッションになり、全履歴の再送と長時間化を繰り返すためである。
    // トップレベル添付だけは最終ファイル投稿のtsが配送結果で初めて分かるため、
    // 検証済みのfilesUploadV2応答と履歴照合を受け取るまで保存しない。
    if (result.sessionId && (attachments.length === 0 || threadTs)) {
      await saveThread(channel, progressThreadTs, threadEntry);
    }

    // Socket Modeでは表示失敗を実行失敗扱いにしない。厳格な配送モードではこの処理が成功して
    // からmessageを削除するため、最終表示の失敗を再配信可能な失敗として返す。
    let finalDeliveryError;
    let deliveryResult;
    let finalDeliverySucceeded = false;
    try {
      deliveryResult = await reporter.finish({ messages: fullMessages, metrics, resultText: result.result, attachments });
      finalDeliverySucceeded = Boolean(deliveryResult);
      if (requireSuccessfulDelivery && !deliveryResult) {
        finalDeliveryError = new Error('Final Slack delivery failed');
      }
    } catch (e) {
      logger.error('Failed to render final message', { error: e.message });
      if (e.attachmentDeliveryFailed === true || requireSuccessfulDelivery) finalDeliveryError = e;
    }

    const continuationThreadTs = attachments.length > 0
      ? (threadTs || deliveryResult?.threadTs)
      : progressThreadTs;
    if (attachments.length > 0 && !threadTs && finalDeliverySucceeded && continuationThreadTs) {
      try {
        await saveThread(channel, continuationThreadTs, threadEntry);
      } catch (error) {
        logger.warn('Failed to save final attachment thread mapping after delivery', {
          error: error.message,
          threadTs: continuationThreadTs,
        });
      }
    }

    if (finalDeliveryError) throw finalDeliveryError;

    await setStatusReaction(
      result.isError ? requestBotProfile.profile.reactions.failed : requestBotProfile.profile.reactions.completed,
      requestBotProfile.profile.reactions.started,
    );

    if (requireSuccessfulDelivery && result.isError) {
      const error = new Error('Agent execution failed');
      error.finalDeliverySucceeded = true;
      throw error;
    }

    logger.info('Execution completed', {
      threadTs: continuationThreadTs || progressThreadTs,
      streaming: useStreaming,
    });

    return {
      sessionId: result.sessionId,
      threadTs: continuationThreadTs || progressThreadTs,
      result,
      cost: result.cost,
      durationMs: result.durationMs,
    };
  } catch (err) {
    // 割り込みによる中断は失敗ではない: 進捗表示を「中断」に畳み、✅/⚠️・saveThread はしない。
    // 後続（最新メッセージ）の新ターンが別バブルで応答するため、放置バブルが残らない。
    if (signal?.aborted) {
      try {
        await reporter.finishInterrupted();
      } catch (e) {
        logger.warn('Failed to collapse interrupted bubble', { error: e.message });
      }
      logger.info('Execution interrupted by new message', { threadTs: progressThreadTs });
      return { aborted: true, threadTs: progressThreadTs };
    }
    logger.error('Execution failed', { error: err.message, stack: err.stack });
    if (!err.finalDeliverySucceeded) {
      try {
        await reporter.finishFatal(err.message, {
          attachmentDeliveryFailed: err.attachmentDeliveryFailed === true,
        });
      } catch (slackErr) {
        logger.error('Failed to send error to Slack', { error: slackErr.message });
      }
    }
    await setStatusReaction(requestBotProfile.profile.reactions.failed, requestBotProfile.profile.reactions.started);
    throw err;
  }
}
