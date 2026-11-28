/**
 * lib/bridge/conversation/message-handler.mjs — メッセージ受信ハンドラ
 *
 * 要求: 02_conversation, 03_approval-flow
 */

import { getBotUserId, getBotId, getUserName, postBlockKit, postMessage, addReaction } from '../slack/slack-notify.mjs';
import { screenMessage } from '../../agent/message-screener.mjs';
import { parseMention } from './message-parser.mjs';
import { buildMessageContent } from './message-context.mjs';
import { getThread } from './thread-store.mjs';
import { buildFullPrompt } from './prompt-builder.mjs';
import { executeInThread } from './executor.mjs';
import { runInterruptible } from './thread-queue.mjs';
import { sendApprovalRequest } from '../approval/mention-notify.mjs';
import { findApprovalByNotifyTs, updateApprovalState, savePendingApproval } from '../approval/approval-store.mjs';
import { directReceiptStore } from './direct-receipt-store.mjs';
import { buildConfirmBlocks } from '../slack/block-kit.mjs';
import { AUTHORIZED_USER, OWNER_NAME, APPROVAL_CHANNEL, DEFAULT_CHANNEL, MENTION_NOTIFY_EXCLUDE, defaults, getWorkspaceRuntimeConfig } from '../../config/config.mjs';
import { isAllowlisted } from '../../config/allowlist.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { isMessageChannelAllowed } from '../../config/runtime-channel-gate.mjs';
import { loadBotProfile, restoreBotProfileSnapshot } from '../../config/bot-profile.mjs';
import { resolveWorkspaceForChannel, WorkspaceRouteRejectedError } from '../../config/workspace-config.mjs';
import { findLocalReply, buildLocalReplyContext } from '../integrations/local-replies.mjs';
import { makeThreadKey } from './thread-store-schema.mjs';

const logger = createLogger('handler-message');

// 処理中メッセージの重複ガード（同じtsの二重処理を防止）
const processing = new Set();

// 担当者メンション検知パターン
const isOwnerMention = text => text.includes(`<@${AUTHORIZED_USER}>`) || (Boolean(OWNER_NAME) && text.includes(OWNER_NAME));

async function loadRequestBotProfile(message, channel, profileId) {
  try {
    return loadBotProfile({
      profileId: profileId || defaults.botProfile || undefined,
      platform: process.env.CC_SLACK_BRIDGE_PLATFORM || 'macos',
    });
  } catch (error) {
    logger.error('Bot profile could not be loaded', {
      profileId: defaults.botProfile || 'assistant',
      error: error.message,
    });
    try { await addReaction(channel, message.ts, 'warning'); } catch {}
    try {
      await postMessage(channel, '⚠️ Botの設定を読み込めません。管理者に連絡してください。', {
        thread_ts: message.thread_ts || message.ts,
      });
    } catch (notifyError) {
      logger.warn('Failed to notify bot profile configuration error', { error: notifyError.message });
    }
    return null;
  }
}

async function loadRequestWorkspaceRuntime(message, channel) {
  try {
    return getWorkspaceRuntimeConfig();
  } catch (error) {
    logger.error('Workspace configuration could not be loaded', {
      error: error.message,
    });
    try { await addReaction(channel, message.ts, 'warning'); } catch {}
    try {
      await postMessage(channel, '⚠️ Botの設定を読み込めません。管理者に連絡してください。', {
        thread_ts: message.thread_ts || message.ts,
      });
    } catch (notifyError) {
      logger.warn('Failed to notify workspace configuration error', { error: notifyError.message });
    }
    return null;
  }
}

async function restoreRequestBotProfile(snapshot, message, channel) {
  try {
    return restoreBotProfileSnapshot(snapshot);
  } catch (error) {
    logger.error('Stored bot profile could not be restored', {
      profileId: snapshot?.profile?.id,
      error: error.message,
    });
    try { await addReaction(channel, message.ts, 'warning'); } catch {}
    try {
      await postMessage(channel, '⚠️ Botの設定を読み込めません。管理者に連絡してください。', {
        thread_ts: message.thread_ts || message.ts,
      });
    } catch (notifyError) {
      logger.warn('Failed to notify bot profile configuration error', { error: notifyError.message });
    }
    return null;
  }
}

function buildExecutionSnapshot(workspaceRuntime, workspace) {
  return {
    workspaceId: workspace.workspaceId,
    cwd: workspace.cwd,
    enginePolicy: workspaceRuntime.enginePolicy,
  };
}

function resolveRequestWorkspace(workspaceRuntime, channel, threadTs, messageTs) {
  const threadKey = threadTs || messageTs;
  return resolveWorkspaceForChannel({
    normalizedConfig: workspaceRuntime,
    channelId: channel,
    pinnedWorkspaceId: getThread(channel, threadKey)?.workspaceId,
  });
}

/**
 * メッセージを処理する。
 *
 * ルーティング:
 * 1. 担当者メンション（@アシスタントなし）→ 承認リクエスト
 * 2. @アシスタントメンション + 許可リスト外 → 承認リクエスト
 * 3. @アシスタントメンション + 許可リスト内 → 直接応答
 */
async function handleMessage(message, {
  requireDurableCompletion = false,
  requireSuccessfulDelivery = false,
  eventId,
  beforeDirectDone,
  workspaceRuntime: preloadedWorkspaceRuntime,
} = {}) {
  let workspaceRuntime = preloadedWorkspaceRuntime;

  if (!isMessageChannelAllowed({
    channelId: message?.channel,
    configuredChannelId: DEFAULT_CHANNEL,
    workspaceRuntime,
  })) return { status: 'ignored' };

  const approvalId = `${message.channel}:${message.ts}`;
  if (eventId) logger.info('Queued message received', { eventId, approvalId });
  if (requireDurableCompletion && directReceiptStore.get(approvalId)?.state === 'direct_done') {
    logger.info('Queued message already completed', { eventId, approvalId });
    return { status: 'duplicate', approvalId };
  }

  // 重複ガード: 同じtsが処理中ならスキップ
  const messageKey = makeThreadKey(message.channel, message.ts);
  if (processing.has(messageKey)) {
    logger.info('Duplicate message skipped', { eventId, channel: message.channel, ts: message.ts });
    return { status: 'duplicate', approvalId };
  }
  processing.add(messageKey);

  try {
    return await _handleMessageInner(message, {
      requireDurableCompletion,
      requireSuccessfulDelivery,
      beforeDirectDone,
      workspaceRuntime,
    });
  } finally {
    processing.delete(messageKey);
  }
}

async function _handleMessageInner(message, {
  requireDurableCompletion,
  requireSuccessfulDelivery,
  beforeDirectDone,
  workspaceRuntime: preloadedWorkspaceRuntime,
}) {
  const botUserId = await getBotUserId();
  // 自分自身の投稿は無視（catchup 経由でも安全に弾けるよう、Bolt subscribe 側のフィルタとは別に
  // ここでも判定する。意図: catchup の searchMessages は bot 自身の返信もヒットさせ、
  // ownerMentionPattern にマッチして自己ループが発生する）
  if (message.user && message.user === botUserId) return { status: 'ignored' };
  if (message.bot_id) {
    const myBotId = await getBotId();
    if (message.bot_id === myBotId) return { status: 'ignored' };
  }
  const channel = message.channel;
  const threadTs = message.thread_ts;
  const text = message.text || '';
  const { mentioned, cleanText } = parseMention(text, botUserId);

  // #bot-mentions での指示返信を検知（awaiting_instruction状態のスレッド）
  if (channel === APPROVAL_CHANNEL && threadTs && isAllowlisted(message.user)) {
    const match = findApprovalByNotifyTs(threadTs);
    if (match?.data?.state === 'awaiting_instruction') {
      await handleInstructionReply(match.id, match.data, text, channel, threadTs, message);
      return { status: 'done' };
    }
  }

  const localReply = isAllowlisted(message.user) ? findLocalReply(message) : null;

  if (localReply && directReceiptStore.get(`${channel}:${message.ts}`)?.state === 'direct_done') {
    return { status: 'duplicate' };
  }

  // 通知先チャンネル（#bot-mentions）からのメッセージは無視
  // 理由: アシスタント自身の通知に「担当者」が含まれ、自己ループが発生するため
  if (channel === APPROVAL_CHANNEL && !localReply
   ) {
    return { status: 'ignored' };
  }

  // 通知除外リストの送信者（example-bot 等の bot）→ @アシスタントなしの担当者メンションのみスキップ。
  // @アシスタント直接メンションは通常の allowlist/承認フローに流す（260630 修正: 従来は全メッセージを
  // ブロックしていたため、allowlist に入れても @アシスタント メンションに応答できなかった）。
  if (MENTION_NOTIFY_EXCLUDE.has(message.user) && !mentioned) return { status: 'ignored' };

  // 担当者メンション（@アシスタントなし + 許可リスト外の投稿）→ スクリーニング → 承認フロー
  const ownerMentioned = isOwnerMention(text) && !mentioned && !isAllowlisted(message.user);
  if (ownerMentioned) {
    const workspaceRuntime = preloadedWorkspaceRuntime || await loadRequestWorkspaceRuntime(message, channel);
    if (!workspaceRuntime) return { status: 'config_error' };
    const botProfile = await loadRequestBotProfile(message, channel, workspaceRuntime.bot.profile);
    if (!botProfile) return { status: 'profile_error' };
    let workspace;
    try {
      workspace = resolveRequestWorkspace(workspaceRuntime, channel, threadTs, message.ts);
    } catch (error) {
      if (!(error instanceof WorkspaceRouteRejectedError)) throw error;
      logger.info('Workspace route rejected', { channel, reason: error.code });
      return { status: 'ignored', reason: error.code };
    }
    const mentionContent = text.replace(new RegExp(`<@${AUTHORIZED_USER}>`, 'g'), '').trim();
    return routeToApproval(
      message,
      channel,
      mentionContent,
      'owner',
      botProfile,
      buildExecutionSnapshot(workspaceRuntime, workspace),
    );
  }

  // メンション必須
  if (!mentioned && !localReply) return { status: 'ignored' };

  // persona、利用権限、workspace routeを一つの依頼snapshotとして固定する。
  // この後に設定ファイルが変わっても、走行中jobの組合せは変えない。
  const workspaceRuntime = preloadedWorkspaceRuntime || await loadRequestWorkspaceRuntime(message, channel);
  if (!workspaceRuntime) return { status: 'config_error' };
  const botProfile = await loadRequestBotProfile(message, channel, workspaceRuntime.bot.profile);
  if (!botProfile) return { status: 'profile_error' };

  let workspace;
  try {
    workspace = resolveRequestWorkspace(workspaceRuntime, channel, threadTs, message.ts);
  } catch (error) {
    if (!(error instanceof WorkspaceRouteRejectedError)) throw error;
    logger.info('Workspace route rejected', { channel, reason: error.code });
    return { status: 'ignored', reason: error.code };
  }
  const executionSnapshot = buildExecutionSnapshot(workspaceRuntime, workspace);

  const existingAllowlisted = isAllowlisted(message.user);
  const botAllowsUser = workspaceRuntime.bot.allowedUsers === null
    || workspaceRuntime.bot.allowedUsers.includes(message.user);
  // listed 相当の信頼ユーザー判定（従来の directlyAllowed と同一）。
  const listedAllowed = existingAllowlisted && botAllowsUser;
  // respondPolicy=anyone のworkspace（要求11・ADR-017）では、チャンネルに投稿できる人なら
  // 誰でも承認フローなしで直接応答する。workspaceでコンテキストが分離されているため、
  // 「チャンネルに入れる人＝話しかけてよい人」に倒す。スクリーニングの免除（下記）は
  // 信頼ユーザーに限定したままにし、オープンチャンネルの挨拶・インジェクション選別は維持する。
  if (localReply && !listedAllowed) return { status: 'ignored' };
  const directlyAllowed = listedAllowed || workspace.respondPolicy === 'anyone';

  // 共通スクリーニング（オーナー・許可リスト内の人間以外）。返事する価値がないメッセージ
  // （挨拶・確認応答・インジェクション等）はスタンプだけ打って終了。
  // 免除の理由:
  //   - オーナー: 指示を「インジェクション」扱いする意味がない（260630 誤検知修正）
  //   - 許可リスト内の人間: オーナーと同じ挙動にする（260718）。挨拶だけでも応答する
  // 許可リスト内でも bot（message.bot_id あり）はスクリーニングを通す: bot 同士が
  // 「承知しました」「確認しました」を往復する無限ループをここで止めるため
  const allowlistedHuman = listedAllowed && !message.bot_id;
  if (message.user !== AUTHORIZED_USER && !allowlistedHuman) {
    const screening = await screenMessage(cleanText);
    if (screening.classification !== 'respond') {
      await notifyScreenedOut(channel, message.ts, screening.classification, text, botProfile);
      logger.info('Message screened out', {
        classification: screening.classification,
        reason: screening.reason,
        user: message.user, ts: message.ts,
      });
      return { status: 'ignored' };
    }
  }

  // 許可リスト外 → 承認フロー（スクリーニング済みなので直接 sendApprovalRequest）
  if (!directlyAllowed) {
    await sendApprovalRequest({
      message,
      channel,
      mentionContent: cleanText,
      mentionType: 'assistant',
      botProfile,
      executionSnapshot,
    });
    return { status: 'done' };
  }

  const threadKey = threadTs || message.ts;
  const queueKey = makeThreadKey(channel, threadKey);

  // 許可リスト内からの直接メンション → 応答
  // 実行開始前にディスクへ記録: プロセス再起動後も catchup がこのメッセージを再処理しないようにする
  const directApprovalId = `${channel}:${message.ts}`;
  directReceiptStore.save(directApprovalId, { state: 'direct_processing', channel }, { requireDisk: requireDurableCompletion });

  // 意図: direct_processing は「処理中」マーカー。実行が完了/失敗したら必ず終端化する。
  // 終端化しないと catchup(:79) が永久にこのエントリを見てスキップし、失敗した返信が
  // 二度と回収されない（= 後続詰まりの原因）。成功時は direct_done に更新（catchup はスキップ継続）、
  // 失敗時はエントリ削除（catchup が再処理できるよう墓標を残さない）。
  try {
    // 割り込み（Esc 相当）: 同一スレッドで応答中に新メッセージが来たら、走行中プロセスを SIGTERM で
    // 中断してから最新メッセージで resume し直す。「同一スレッドで生きているプロセスは最大1つ」を
    // 保証し、並行 resume による同一セッションファイルへの二重書き込み（競合・作業消失）を防ぐ。
    // runOnce は呼ばれるたびに getThread で最新状態を読み直すので、再起動時に最新メッセージを拾える。
    await runInterruptible(queueKey, async (signal) => {
      const userName = await getUserName(message.user);
      const replyContent = await buildMessageContent({ mentionContent: cleanText, originalMessage: message });
      const content = localReply ? `${buildLocalReplyContext(localReply, message)}\n\n${replyContent}` : replyContent;
      const thread = getThread(channel, threadKey);
      const currentEngine = workspaceRuntime.enginePolicy.engine;
      const engineSession = thread?.sessions?.[currentEngine];
      const canResumeThread = Boolean(engineSession?.sessionId);

      if (canResumeThread) {
        // Resume: 差分コンテキスト送信（lastProcessedTs 以降の新規メッセージのみ）
        const prompt = await buildFullPrompt({ content, channel, userName, userId: message.user, threadTs: threadKey, triggerTs: message.ts, lastProcessedTs: engineSession.lastProcessedTs, botProfile });
        logger.info('Resuming session', { threadTs: threadKey, channel, engine: currentEngine, lastProcessedTs: engineSession.lastProcessedTs });
        await executeInThread({ prompt, channel, threadTs: threadKey, sessionId: engineSession.sessionId, lastProcessedTs: message.ts, triggerTs: message.ts, userId: message.user, signal, requireSuccessfulDelivery, loggerName: 'listener-resume', botProfile, workspaceId: workspace.workspaceId, cwd: workspace.cwd, enginePolicy: workspaceRuntime.enginePolicy });
      } else if (threadTs) {
        // New session in thread: 全履歴を含める
        const prompt = await buildFullPrompt({ content, channel, userName, userId: message.user, threadTs: threadKey, triggerTs: message.ts, botProfile });
        logger.info('New session from thread', { threadTs: threadKey, channel, currentEngine });
        await executeInThread({ prompt, channel, threadTs: threadKey, lastProcessedTs: message.ts, triggerTs: message.ts, userId: message.user, signal, requireSuccessfulDelivery, loggerName: 'listener-thread', botProfile, workspaceId: workspace.workspaceId, cwd: workspace.cwd, enginePolicy: workspaceRuntime.enginePolicy });
      } else {
        logger.info('New top-level message', { channel });
        const prompt = await buildFullPrompt({ content, channel, userName, userId: message.user, botProfile });
        await executeInThread({ prompt, channel, threadTs: threadKey, lastProcessedTs: message.ts, triggerTs: message.ts, userId: message.user, signal, requireSuccessfulDelivery, loggerName: 'listener-new', botProfile, workspaceId: workspace.workspaceId, cwd: workspace.cwd, enginePolicy: workspaceRuntime.enginePolicy });
      }
    });

    // 成功: 終端化（catchup はこの完了済みメッセージを再処理しない）
    beforeDirectDone?.();
    directReceiptStore.save(directApprovalId, { state: 'direct_done', channel }, { requireDisk: requireDurableCompletion });
    return { status: 'done', approvalId: directApprovalId };
  } catch (err) {
    // 失敗: 墓標を残さず削除 → catchup が拾い直して再処理できる
    directReceiptStore.delete(directApprovalId);
    throw err;
  }
}

/**
 * 指示付き返信モード: 担当者の指示を受け取り、アシスタントの返信案を生成してプレビュー表示する。
 */
async function handleInstructionReply(approvalId, pending, instruction, channel, threadTs, message) {
  logger.info('Processing instruction reply', { approvalId });

  const botProfile = await restoreRequestBotProfile(pending.botProfileSnapshot, message, channel);
  if (!botProfile) return;

  // 状態を generating に更新（二重処理防止）
  updateApprovalState(approvalId, 'generating');

  try {
    const { originalChannel, originalThreadTs, originalUserName, mentionContent, originalMessage } = pending;

    const content = await buildMessageContent({ mentionContent, originalMessage });

    // プロンプトに担当者の指示を追加
    const prompt = await buildFullPrompt({
      content,
      channel: originalChannel,
      userName: originalUserName,
      userId: pending.originalUser,
      threadTs: originalMessage.thread_ts || undefined,
      triggerTs: originalMessage.ts || undefined,
      instruction,
      botProfile,
    });

    // Claude Codeで返信テキストを生成（#bot-mentionsスレッドに進捗表示）
    const { result, durationMs, cost } = await executeInThread({
      prompt,
      channel,
      threadTs,
      loggerName: 'listener-instruct',
      botProfile,
      workspaceId: pending.executionSnapshot?.workspaceId,
      cwd: pending.executionSnapshot?.cwd,
      enginePolicy: pending.executionSnapshot?.enginePolicy,
    });

    const replyText = result?.result || botProfile.profile.approval.replyUnavailableText;

    // 生成結果をapproval-storeに保存
    updateApprovalState(approvalId, 'awaiting_confirm', {
      draftReply: replyText,
      draftToolCount: result?.numTurns || 0,
      draftDurationMs: durationMs || 0,
      draftCost: cost || 0,
    });

    // プレビュー + 確認ボタンを #bot-mentions スレッドに投稿
    const confirmBlocks = buildConfirmBlocks({ previewText: replyText, approvalId, approval: botProfile.profile.approval });
    await postBlockKit(channel, confirmBlocks, botProfile.profile.approval.draftTitle, { thread_ts: threadTs });

    logger.info('Instruction reply preview posted', { approvalId, textLength: replyText.length });
  } catch (err) {
    logger.error('Instruction reply failed', { error: err.message, stack: err.stack, approvalId });
    // 失敗したら awaiting_instruction に戻す（リトライ可能）
    updateApprovalState(approvalId, 'awaiting_instruction');
    await postMessage(channel, botProfile.profile.approval.instructionFailedText, { thread_ts: threadTs });
  }
}

/**
 * Bolt app にメッセージハンドラを登録する。
 */
export function registerMessageHandler(app) {
  app.message(async ({ message }) => {
    let workspaceRuntime;

    // 編集通知などのメタイベントはスキップする。file_shareは利用者の
    // 添付付き依頼そのものなので、通常メッセージと同じ経路へ通す。
    if (message.subtype && !['bot_message', 'file_share'].includes(message.subtype)) return;
    // 自分自身のbot投稿は無視
    // bot メッセージでは message.user が未設定の場合があるため、bot_id でも判定する
    if (message.bot_id) {
      const myBotId = await getBotId();
      if (message.bot_id === myBotId) return;
    }

    try {
      await handleMessage(message, { workspaceRuntime });
    } catch (err) {
      logger.error('handleMessage failed', { error: err.message, stack: err.stack });
    }
  });
}

/**
 * スクリーニング → 承認リクエストの共通処理。
 * PATH A（担当者メンション）と PATH B（@アシスタントメンション）で共有。
 */
async function routeToApproval(message, channel, mentionContent, mentionType, botProfile, executionSnapshot) {
  const text = message.text || '';
  const screening = await screenMessage(mentionContent);
  if (screening.classification !== 'respond') {
    await notifyScreenedOut(channel, message.ts, screening.classification, text, botProfile);
    logger.info('Message screened out', { classification: screening.classification, reason: screening.reason, user: message.user, ts: message.ts });
    return { status: 'ignored' };
  }
  await sendApprovalRequest({ message, channel, mentionContent, mentionType, botProfile, executionSnapshot });
  return { status: 'done' };
}

/**
 * スクリーニングで除外されたメッセージに対するリアクション + 通知。
 */
async function notifyScreenedOut(channel, messageTs, classification, messageText, botProfile) {
  // approval-store に記録して catchup での再処理を防止
  const approvalId = `${channel}:${messageTs}`;
  savePendingApproval(approvalId, { state: 'screened_out', classification, channel });

  const screening = botProfile.profile.screening;
  const emoji = classification === 'injection' ? screening.injectionReaction : screening.ignoredReaction;
  try {
    await addReaction(channel, messageTs, emoji);
  } catch (err) {
    logger.warn('Failed to add screening reaction', { error: err.message });
  }

  const msgUrl = `${(process.env.SLACK_WORKSPACE_URL || 'https://app.slack.com').replace(/\/$/, '')}/archives/${channel}/p${messageTs.replace('.', '')}`;
  const label = classification === 'injection' ? screening.injectionLabel : screening.ignoredLabel;
  const firstLine = (messageText || '').split('\n')[0].slice(0, 100);
  await postMessage(APPROVAL_CHANNEL, `${label}: ${firstLine} ${msgUrl}`);
}

// handleMessage をテストや catchup から使えるようにexport
export { handleMessage };
