import { restartListener } from './engine-switcher.mjs';
import { postEphemeral } from '../bridge/slack/slack-notify.mjs';
import { ensureSlackBotToken } from '../bridge/slack/slack-bot-token.mjs';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function notifyListenerRestart({
  payload,
  ensureSlackBotToken: ensureToken = ensureSlackBotToken,
  restartListener: restart = restartListener,
  postEphemeral: post = postEphemeral,
  logger,
  sleepFn = sleep,
} = {}) {
  const { channel, user, threadTs, previousEngine, nextEngine } = payload;

  try {
    await ensureToken();
  } catch {
    logger.error('Restart listener notification skipped: Slack bot token unavailable');
    return { ok: false, reason: 'token-unavailable' };
  }

  try {
    await restart();
    await sleepFn(1500);
    await post({
      channel,
      user,
      thread_ts: threadTs,
      text: `engine 切替が完了しました: ${nextEngine}`,
      blocks: [{
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `✅ engine切替完了: \`${previousEngine} → ${nextEngine}\`\nlistener再起動完了しました`,
        },
      }],
    });
    return { ok: true };
  } catch (err) {
    logger.error('Restart listener notification failed', { error: err.message, stack: err.stack });
    try {
      await post({
        channel,
        user,
        thread_ts: threadTs,
        text: 'listener 再起動に失敗しました',
        blocks: [{
          type: 'section',
          text: { type: 'mrkdwn', text: `❌ listener再起動に失敗しました\n\`${err.message}\`` },
        }],
      });
    } catch (notifyErr) {
      logger.error('Failure notification failed', { error: notifyErr.message });
    }
    return { ok: false, reason: 'restart-failed' };
  }
}
