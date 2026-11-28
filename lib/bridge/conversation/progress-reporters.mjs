/**
 * progress-reporters.mjs — Slack 進捗表示の2系統（Block Kit更新 / chat streaming）。
 * execute-and-reply から実行本体を分離し、表示の責務をここへ閉じ込める。
 */

import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { postMessage, postBlockKit, replyInThread, updateMessage, uploadFiles, deleteMessage } from '../slack/slack-notify.mjs';
import { formatProgressBlocks, formatFinalBlocks, formatStopStreamBlocks, formatRebuildBlocks, formatFallbackProgressBlocks } from '../slack/message-formatter.mjs';

export const WORKSPACE_WAITING_TEXT = '⏳ ほかの処理を実行中です。順番が来たらこのまま続けます';

export function readEffortLevel() {
  try {
    const settings = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf-8'));
    return settings.effortLevel || null;
  } catch {
    return null;
  }
}

/**
 * Check if a result indicates a session resume failure.
 * Claude CLI returns isError:true with error details in stderr when --resume fails.
 * @param {Object} result - Result from runSkill
 * @returns {boolean}
 */
export function isResumeError(result) {
  if (!result.isError) return false;
  if (result.subtype === 'resume_error') return true;
  const detail = (result.errorDetail || '').toLowerCase();
  if (detail.includes('codex resume failed')) return true;
  return (
    detail.includes('--resume requires a valid session') ||
    detail.includes('is not a uuid') ||
    detail.includes('does not match any session') ||
    detail.includes('invalid session')
  );
}

export function pickThinking(botProfile) {
  const messages = botProfile.profile.progress.messages;
  return messages[Math.floor(Math.random() * messages.length)];
}

async function replaceProgressWithFiles({ channel, threadTs, progressTs, files, text, blocks, logger }) {
  let delivery;
  try {
    delivery = await uploadFiles({ channel, threadTs, files, text, blocks });
    if (!threadTs && !delivery?.threadTs) {
      throw new Error('Slack file upload response did not include the final post timestamp.');
    }
  } catch (error) {
    error.attachmentDeliveryFailed = true;
    throw error;
  }
  if (!progressTs) return { delivered: true, ...delivery };
  try {
    await deleteMessage(channel, progressTs);
  } catch (error) {
    logger.warn('Failed to delete progress message after file upload', { error: error.message });
  }
  return { delivered: true, ...delivery };
}

/**
 * 従来方式のレポーター: 進捗バブルを1つ投稿し、chat.update で書き換え続ける。
 */
export async function createLegacyReporter({ channel, threadTs, initialThinking, botProfile, logger }) {
  const initialBlocks = formatProgressBlocks({ thinkingText: initialThinking });
  const { ts } = threadTs
    ? await postBlockKit(channel, initialBlocks, initialThinking, { thread_ts: threadTs })
    : await postBlockKit(channel, initialBlocks, initialThinking);

  const progressTs = ts;
  // 新規トップレベル投稿はそれ自体がスレッド親になる
  const progressThreadTs = threadTs || ts;

  const msgSteps = [];
  const toolSteps = [];
  let updateQueue = Promise.resolve();
  let lastUpdateAt = 0;
  const UPDATE_INTERVAL = 1500;

  function scheduleUpdate() {
    updateQueue = updateQueue.then(async () => {
      const now = Date.now();
      if (now - lastUpdateAt < UPDATE_INTERVAL) return;
      lastUpdateAt = now;
      try {
        const thinkingText = pickThinking(botProfile);
        const blocks = formatProgressBlocks({ thinkingText, msgSteps, toolSteps });
        await updateMessage(channel, progressTs, thinkingText, { blocks });
      } catch (e) {
        logger.warn('Failed to update progress', { error: e.message });
      }
    });
  }

  return {
    progressThreadTs,
    toolCount: () => toolSteps.length,

    onProgress({ text, toolCalls }) {
      if (toolCalls.length > 0) {
        toolSteps.push(`🔧 ${toolCalls.join(', ')}`);
      }
      if (text) {
        const firstLine = text.split('\n')[0].slice(0, 100);
        if (firstLine) msgSteps.push(firstLine);
      }
      scheduleUpdate();
    },

    reset() {
      msgSteps.length = 0;
      toolSteps.length = 0;
    },

    async settle() {
      await updateQueue;
    },

    async finish({ messages, metrics, resultText, attachments = [] }) {
      const blocks = formatFinalBlocks({ messages, toolCount: toolSteps.length, ...metrics });
      const lastMessageRaw = messages.length > 0
        ? messages[messages.length - 1]
        : (resultText || '(no output)');
      if (attachments.length > 0) {
        return replaceProgressWithFiles({
          channel,
          threadTs,
          progressTs,
          files: attachments,
          text: lastMessageRaw,
          blocks,
          logger,
        });
      }
      await updateMessage(channel, progressTs, lastMessageRaw.slice(0, 200), { blocks });
      return true;
    },

    async finishInterrupted() {
      try { await updateQueue; } catch {}
      await updateMessage(channel, progressTs, botProfile.profile.progress.interruptedText, {
        blocks: [{
          type: 'context',
          elements: [{ type: 'mrkdwn', text: `${initialThinking}\n${botProfile.profile.progress.interruptedNote}` }],
        }],
      });
    },

    async finishFatal(message, { attachmentDeliveryFailed = false } = {}) {
      const failureText = attachmentDeliveryFailed
        ? '❌ 添付ファイルの送信に失敗しました。'
        : `❌ 実行エラー: ${message}`;
      await updateMessage(channel, progressTs, failureText);
    },
  };
}


/**
 * ストリーミング方式のレポーター: chat.startStream で1メッセージを開き、
 * 本文と思考ステップを追記していき、chat.stopStream で確定する。
 */
export async function createStreamingReporter({ channel, threadTs, recipientUserId, initialThinking, botProfile, logger, streamFactory }) {
  const { createStreamReply } = streamFactory
    ? { createStreamReply: streamFactory }
    : await import('../slack/stream-reply.mjs');

  const stream = await createStreamReply({ channel, threadTs, recipientUserId, thinkingTitle: initialThinking, logger });
  await stream.start(initialThinking);

  let queue = Promise.resolve();
  let dropped = false;

  function enqueue(fn) {
    queue = queue.then(fn).catch((e) => {
      // 1回でも append に失敗したらストリームは壊れているとみなし、以降の追記を諦める。
      // 本体（Claude Code の実行）は止めない。
      dropped = true;
      logger.warn('Failed to append to stream', { error: e.message });
    });
  }

  /**
   * ストリーム失効後、chat.update へフォールバックする間隔。
   * 従来方式 createLegacyReporter の UPDATE_INTERVAL と同じ値（chat.update は Tier 3 = 50回/分、
   * 1.5秒間隔なら 40回/分で収まる）。
   */
  const FALLBACK_UPDATE_INTERVAL = 1500;
  let lastFallbackAt = 0;
  let fallbackNotified = false;

  /**
   * ストリーム失効後の進捗更新。
   *
   * 意図: chat.startStream で開いたストリームは開始から約5分で Slack 側に閉じられ、以降の
   * chat.appendStream は失敗する（2026-08-06 実測: 302秒で message_not_in_streaming_state。
   * 伸ばすパラメータは無く、公式ドキュメントにも寿命の記載は無い）。失効後は
   * 「凍っている間、依頼者に何も見えない」状態を放置せず、ストリーミング導入前と同じ
   * chat.update による進捗更新へ切り替える。失効したストリームのメッセージにも chat.update は
   * 通る（2026-08-06 実測。deliver() が既にこれに依存している）。
   *
   * 蓄積（record）は毎回進めるが、Slack への反映は chat.update と同じ間隔（1.5秒）にスロットルする。
   * 失敗しても実行本体は止めない（例外を投げない）。
   */
  async function fallbackProgress({ text, toolCalls }) {
    if (!fallbackNotified) {
      fallbackNotified = true;
      logger.info('Stream expired; falling back to chat.update progress');
    }

    stream.record({ text, toolCalls });

    const now = Date.now();
    if (now - lastFallbackAt < FALLBACK_UPDATE_INTERVAL) return;
    lastFallbackAt = now;

    try {
      const blocks = formatFallbackProgressBlocks({
        card: stream.cardBlock(),
        texts: stream.textLog(),
        thinkingText: pickThinking(botProfile),
      });
      await stream.rebuild({ blocks, text: stream.textLog().at(-1) || initialThinking });
    } catch (e) {
      logger.warn('Failed to update progress after stream expiry', { error: e.message });
    }
  }

  /**
   * chat.stopStream を投げる。失敗しても例外を上げず、成否を真偽値で返す。
   *
   * 意図: chat.startStream で開いたストリームは、開いてから約5分で Slack 側が閉じる
   * （2026-08-06 実測: 60秒ごとに append し続けても302秒で message_not_in_streaming_state。
   * 放置でも同じ。つまり無通信タイムアウトではなく寿命）。5分を超える実行では stop も必ず失敗するが、
   * ここで例外を上げると呼び出し元の catch へ飛び、エラー通知まで同じ死んだストリームへ投げて
   * 二重に失敗する。実際 7/28 のストリーミング導入以降、300秒超えの実行9件すべてが
   * 「作業は成功しているのに Slack には赤い⚠️しか残らない」状態になっていた。
   *
   * @returns {Promise<boolean>} stop が通ったら true
   */
  async function stopStream(args) {
    try {
      await stream.stop(args);
      return true;
    } catch (e) {
      dropped = true;
      logger.warn('Failed to stop stream (expired?)', { error: e.message });
      return false;
    }
  }

  /**
   * 最終表示を届ける。chat.update（同じバブルの組み直し）→ スレッドへの新規投稿 の順に試す。
   *
   * 失効したストリームのメッセージにも chat.update / chat.postMessage は通る（2026-08-06 実測）。
   * つまり結果を届ける手段は生きているので、stop が失敗したときは必ずどちらかで出し切る。
   *
   * @param {boolean} params.mustDeliver stop が通っていない＝本文が未達なので、
   *   組み直しに失敗したらスレッドへ投稿し直す
   */
  async function deliver({ blocks, text, mustDeliver }) {
    try {
      if (await stream.rebuild({ blocks, text })) return true;
      logger.warn('No stream ts to update');
    } catch (e) {
      logger.warn('Failed to rebuild streamed message', { error: e.message });
    }
    if (!mustDeliver) return false;
    try {
      await postBlockKit(channel, blocks, text || '(no output)', { thread_ts: threadTs });
      return true;
    } catch (e) {
      logger.error('Failed to deliver final message to Slack', { error: e.message });
      return false;
    }
  }

  return {
    progressThreadTs: threadTs,
    toolCount: () => stream.toolCount(),

    onProgress({ text, toolCalls }) {
      if (dropped) {
        enqueue(() => fallbackProgress({ text, toolCalls }));
        return;
      }
      enqueue(() => stream.progress({ text, toolCalls }));
    },

    reset() {
      // resume 失敗のやり直し時。既に流した本文は消せないので、区切りだけ入れて続ける。
      if (dropped) return;
      enqueue(() => stream.progress({ text: botProfile.profile.progress.resumeResetText }));
    },

    async settle() {
      await queue;
    },

    async finish({ messages, metrics, resultText, attachments = [] }) {
      await queue;
      // 本文はすべて流し終えている。本文が1度も流れなかったときだけ保険で最終出力を足す。
      // エラー時の詳細は formatStopStreamBlocks 側のエラー section が持つので、ここでは足さない（二重表示の防止）。
      const streamedNothing = messages.length === 0;
      const stopped = await stopStream({
        markdownText: streamedNothing && !metrics.isError ? (resultText || '(no output)') : undefined,
        blocks: formatStopStreamBlocks({ toolCount: stream.toolCount(), ...metrics }),
      });

      // 流し終えたら chat.update で組み直し、中間テキストとフッターを小さい灰色へ落とす。
      //
      // textLog はストリームへ流し込めた本文しか持たない。失効後の発言は追記を諦めているので
      // 入っておらず、そのまま組み直すと「バブルは戻ったが中身は失効時点のまま」になる
      // （2026-08-07 の実測で最終回答が欠けていた）。実行側が持つ最終出力が末尾と違えば継ぎ足す。
      // 判断材料は messages（onProgress が渡した最新の本文）だけにする。resultText は
      // CLI の最終出力で体裁が違うことがあり、これで比べると正常系でも本文が重複する。
      const streamedTexts = stream.textLog();
      const finalText = messages.at(-1);
      const texts = finalText && streamedTexts.at(-1) !== finalText
        ? [...streamedTexts, finalText]
        : streamedTexts;

      const blocks = formatRebuildBlocks({
        card: stream.cardBlock(),
        texts,
        resultText,
        toolCount: stream.toolCount(),
        ...metrics,
      });
      const text = texts.at(-1) || resultText || '';
      if (attachments.length > 0) {
        return replaceProgressWithFiles({
          channel,
          threadTs,
          progressTs: stream.messageTs(),
          files: attachments,
          text,
          blocks,
          logger,
        });
      }
      // stop が通っていれば本文はすでにメッセージへ載っているので、組み直しの失敗は見た目の劣化で済む。
      // 通っていなければ、この組み直しが結果を届ける唯一の経路になる。
      const delivered = await deliver({ blocks, text, mustDeliver: !stopped });
      return stopped || delivered;
    },

    async finishInterrupted() {
      try { await queue; } catch {}
      await stopStream({ markdownText: `\n\n${botProfile.profile.progress.interruptedNote}` });
    },

    async finishFatal(message, { attachmentDeliveryFailed = false } = {}) {
      try { await queue; } catch {}
      if (attachmentDeliveryFailed) {
        const failureText = '❌ 添付ファイルの送信に失敗しました。';
        const failureBlocks = [{
          type: 'section',
          text: { type: 'mrkdwn', text: failureText },
        }];
        try {
          if (await stream.rebuild({ blocks: failureBlocks, text: failureText })) return;
          logger.warn('No stream ts to show attachment delivery failure');
        } catch (e) {
          logger.warn('Failed to show attachment delivery failure on stream message', { error: e.message });
        }
        try {
          await replyInThread(channel, threadTs, failureText);
        } catch (e) {
          logger.error('Failed to deliver attachment error to Slack', { error: e.message });
        }
        return;
      }
      const stopped = await stopStream({ markdownText: `\n\n❌ 実行エラー: ${message}` });
      if (stopped) return;
      // 失効したストリームへは書けないので、スレッドへ直接エラーを出す。
      // ここを黙って落とすと Slack には赤い⚠️のバブルだけが残り、何が起きたか誰にも分からない。
      try {
        await replyInThread(channel, threadTs, `❌ 実行エラー: ${message}`);
      } catch (e) {
        logger.error('Failed to deliver error to Slack', { error: e.message });
      }
    },
  };
}
