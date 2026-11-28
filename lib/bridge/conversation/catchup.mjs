/**
 * lib/bridge/conversation/catchup.mjs — 起動時+定期の未処理メンション補完
 *
 * 要求: 05_catchup
 */

import { readFileSync, writeFileSync } from 'fs';
import { resolveDataFile } from '../../config/runtime-paths.mjs';
import { searchMessages, getChannelHistory, getThreadReplies, getBotUserId, getBotId, fetchMessage, postMessage } from '../slack/slack-notify.mjs';
import { AUTHORIZED_USER, OWNER_NAME, DEFAULT_CHANNEL } from '../../config/config.mjs';
import { getPendingApproval } from '../approval/approval-store.mjs';
import { directReceiptStore } from './direct-receipt-store.mjs';
import { createLogger } from '../../shared/logger.mjs';
import { handleMessage } from './message-handler.mjs';
import { pendingLocalReplyTasks, findLocalReply } from '../integrations/local-replies.mjs';
import { isAllowlisted } from '../../config/allowlist.mjs';
import { isMessageChannelAllowed } from '../../config/runtime-channel-gate.mjs';

const TIMESTAMP_FILE = resolveDataFile('listener.timestamp');
const logger = createLogger('catchup');
const CATCHUP_OVERLAP_SECONDS = 90;

// 処理に失敗したメンションは起点が進むと二度と拾われないため、持ち主へ1回だけ知らせる。
// 261015: アプリ作り直しで未参加のチャンネルの質問が「skipping」で黙って捨てられた。
const notifiedFailures = new Set();

function isCatchupTarget(message, botUserId) {
  const text = message.text || '';
  return text.includes(`<@${botUserId}>`)
    || text.includes(`<@${AUTHORIZED_USER}>`)
    || (Boolean(OWNER_NAME) && text.includes(OWNER_NAME));
}

/**
 * bot の返信が最終応答（formatFinalBlocks）かどうかを判定する。
 * formatFinalBlocks は必ず divider ブロックを含む。進捗バブル（formatProgressBlocks）や
 * 中断メッセージは context ブロックのみで divider を含まない。
 * blocks が無いメッセージ（テキストのみ更新されたエラー表示等）も最終応答とみなさない。
 */
function isFinalReply(message) {
  const blocks = message.blocks;
  if (!Array.isArray(blocks) || blocks.length === 0) return false;
  return blocks.some(b => b.type === 'divider');
}

// search.messages の match.thread_ts は欠落することがあるため、
// permalink (https://.../archives/<channel>/p<ts>?thread_ts=<parent>&cid=<channel>) から拾う
function extractThreadTsFromPermalink(permalink) {
  if (!permalink) return undefined;
  try {
    return new URL(permalink).searchParams.get('thread_ts') || undefined;
  } catch {
    return undefined;
  }
}

// Review tasks, rather than the global mention timestamp, define the recovery
// set. A failed fetch/handler is retried next time while the task remains pending.
export async function catchupLocalReplies() {
  const seen = new Set();
  for (const task of pendingLocalReplyTasks()) {
    if (!isAllowlisted(task.allowedUser)) continue;
    const key = `${task.slackChannel}:${task.slackThreadTs}`;
    if (seen.has(key) || !isMessageChannelAllowed({ channelId: task.slackChannel, configuredChannelId: DEFAULT_CHANNEL })) continue;
    seen.add(key);
    try {
      const replies = await getThreadReplies(task.slackChannel, task.slackThreadTs, { allPages: true });
      for (const reply of replies) {
        const message = { ...reply, channel: task.slackChannel };
        if (!findLocalReply(message)) continue;
        const entry = directReceiptStore.get(`${message.channel}:${message.ts}`);
        if (entry && !directReceiptStore.isStaleProcessing(entry)) continue;
        await handleMessage(message, { requireDurableCompletion: true, requireSuccessfulDelivery: true });
      }
    } catch (error) {
      logger.error('Catchup: local reply recovery failed; pending task will be retried', { channel: task.slackChannel, threadTs: task.slackThreadTs, error: error.message });
    }
  }
}

/**
 * 前回タイムスタンプ以降の未処理メンションを検知・処理する。
 */
export async function catchupMissedMentions() {
  await catchupLocalReplies();
  const now = Date.now() / 1000;
  let lastStartup;

  try {
    lastStartup = parseFloat(readFileSync(TIMESTAMP_FILE, 'utf-8').trim());
  } catch {
    writeFileSync(TIMESTAMP_FILE, String(now));
    logger.info('Catchup: first run, no previous timestamp');
    return;
  }
  const elapsed = now - lastStartup;
  logger.info('Catchup: scanning missed mentions', {
    lastStartup: new Date(lastStartup * 1000).toISOString(),
    elapsedSeconds: Math.round(elapsed),
  });

  const [botUserId, myBotId] = await Promise.all([getBotUserId(), getBotId()]);
  const [botMatches, ownerMatches, textMatches] = await Promise.all([
    searchMessages(`<@${botUserId}>`, { count: 15 }),
    searchMessages(`<@${AUTHORIZED_USER}>`, { count: 15 }),
    OWNER_NAME ? searchMessages(OWNER_NAME, { count: 15 }) : Promise.resolve([]),
  ]);

  // 重複排除（ts + channel で一意）
  const seen = new Set();
  const matches = [...botMatches, ...ownerMatches, ...textMatches].filter((m) => {
    const key = `${m.channel?.id}:${m.ts}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  let processed = 0;
  for (const match of matches) {
    if (parseFloat(match.ts) < lastStartup - CATCHUP_OVERLAP_SECONDS) continue;

    const channelId = match.channel?.id;
    if (!channelId) continue;
    if (!isMessageChannelAllowed({
      channelId,
      configuredChannelId: DEFAULT_CHANNEL,
    })) continue;

    try {
      // approval-storeにエントリがあればスキップ（承認待ち・処理中・完了・却下 全て）。
      // 例外: stale な direct_processing（プロセスが実行中に死んだ墓標）は回収対象として
      // スキップせず再処理する。これをスキップし続けると失敗した返信が永久に拾われない。
      const approvalId = `${channelId}:${match.ts}`;
      const ordinaryApproval = getPendingApproval(approvalId);
      if (ordinaryApproval) {
        logger.info('Catchup: skipping (in approval-store)', { channel: channelId, ts: match.ts, state: ordinaryApproval.state || 'pending' });
        continue;
      }
      const receipt = directReceiptStore.get(approvalId);
      if (receipt && !directReceiptStore.isStaleProcessing(receipt)) {
        logger.info('Catchup: skipping (in direct-receipt-store)', { channel: channelId, ts: match.ts, state: receipt.state || 'pending' });
        continue;
      }
      if (receipt) {
        logger.info('Catchup: recovering stale direct_processing (process likely died mid-run)', { channel: channelId, ts: match.ts });
      }

      // アシスタントが既にリプライ済みならスキップ
      const threadTsFromMatch = match.thread_ts || extractThreadTsFromPermalink(match.permalink);
      const threadTs = threadTsFromMatch || match.ts;
      let replies = [];
      let botNotInChannel = false;
      try {
        // getThreadReplies が mpim/im の missing_scope を User Token に内部フォールバックする。
        // not_in_channel（公開chでbot未参加）は素通しされるので下の分岐で承認フローに回す。
        replies = await getThreadReplies(channelId, threadTs);
      } catch (err) {
        const code = err?.code || '';
        if (code === 'not_in_channel') {
          botNotInChannel = true;
          logger.info('Catchup: bot not in channel, will send approval', { channel: channelId });
        } else if (code === 'channel_not_found' || code === 'thread_not_found') {
          logger.info('Catchup: skipping (channel/thread gone)', { channel: channelId, error: code });
          continue;
        } else {
          throw err;
        }
      }

      if (!botNotInChannel) {
        // このメンションより「後」にアシスタントの**最終応答**があるかで判定する。
        // 進捗バブル（「🤖 確認しています...」等）だけが残っている場合は「未返信」として
        // 再処理する。listener が処理中に死ぬと進捗バブルだけ残り、従来はこれを「返信済み」と
        // 誤判定して再処理が永久にスキップされていた（2026-06-30 修正）。
        // 判定基準: formatFinalBlocks は必ず divider ブロックを含む。
        // 進捗バブル（formatProgressBlocks）は context ブロックのみで divider を含まない。
        const alreadyReplied = replies.some(r =>
          (r.user === botUserId || r.bot_id === myBotId) &&
          parseFloat(r.ts) > parseFloat(match.ts) &&
          isFinalReply(r)
        );
        if (alreadyReplied) continue;
      }

      // メッセージ取得: botが未参加の場合はsearch結果をそのまま使う
      let msgForHandler;
      if (botNotInChannel) {
        msgForHandler = { ...match, thread_ts: threadTsFromMatch, channel: channelId };
      } else {
        const canonical = await fetchMessage(channelId, match.ts, threadTsFromMatch);
        msgForHandler = canonical
          ? { ...canonical, channel: channelId }
          : { ...match, thread_ts: threadTsFromMatch, channel: channelId };
      }

      logger.info('Catchup: processing missed mention', { channel: channelId, ts: match.ts, text: match.text?.slice(0, 100), botNotInChannel });
      await handleMessage(msgForHandler);
      processed++;
    } catch (err) {
      logger.error('Catchup: failed to process match, skipping', {
        channel: channelId, ts: match.ts, error: err.message, stack: err.stack,
      });
      const failureKey = `${channelId}:${match.ts}`;
      if (!notifiedFailures.has(failureKey)) {
        notifiedFailures.add(failureKey);
        const where = match.permalink || `${channelId} ${match.ts}`;
        await postMessage(DEFAULT_CHANNEL,
          `<@${AUTHORIZED_USER}> アシスタントが返せなかった投稿があります: ${where}（${err.code || err.message}）。アシスタントが未参加のチャンネルなら招待してください。`,
        ).catch(notifyErr => logger.warn('Catchup: failure notice failed', { error: notifyErr.message }));
      }
    }
  }

  // listener.timestamp は「catchup が完走した時刻」のみを意味する。
  // ライブイベント処理（message.mjs）では更新しない。
  // 理由: catchup 失敗中にライブイベントが起点を進めると、失敗期間の未返信メンションが
  // 永久に回収対象から外れる。
  // 修正1a: timestamp更新を処理後に移動 + 単調増加
  try {
    const current = parseFloat(readFileSync(TIMESTAMP_FILE, 'utf-8').trim());
    if (now > current) writeFileSync(TIMESTAMP_FILE, String(now));
  } catch {
    writeFileSync(TIMESTAMP_FILE, String(now));
  }

  logger.info('Catchup: done', { processed, matchesFound: matches.length });
}

/**
 * 定期catchup + WebSocketヘルスチェックを開始する。
 *
 * @param {import('@slack/bolt').App} app - Bolt app（auth.test用）
 * @param {number} intervalMs - ポーリング間隔（ミリ秒）
 */
export function startPeriodicCatchup(app, intervalMs = 3 * 60 * 1000) {
  let running = false;

  async function periodicCatchup() {
    if (running) {
      logger.info('Periodic catchup: skipped (already running)');
      return;
    }
    running = true;
    try {
      // WebSocket ヘルスチェック
      try {
        await app.client.auth.test();
      } catch (err) {
        logger.error('WebSocket health check failed, exiting for launchd restart', { error: err.message });
        process.exit(1);
      }
      await catchupMissedMentions();
    } catch (err) {
      logger.error('Periodic catchup failed', { error: err.message, stack: err.stack });
    } finally {
      running = false;
    }
  }

  setInterval(periodicCatchup, intervalMs);
  logger.info('Periodic catchup enabled', { intervalMinutes: intervalMs / 60000 });
}
