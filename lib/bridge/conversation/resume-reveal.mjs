/**
 * lib/bridge/conversation/resume-reveal.mjs — 完了メッセージ右上メニューのハンドラ。
 *
 * resume コマンド表示と engine 切替を、押した本人にだけ ephemeral で返す。
 * 意図: モバイルで操作項目を本文にベタ出しすると存在感が大きい。普段は右上メニューに畳み、
 * 必要なときだけ本人が取り出す。
 */

import { createLogger } from '../../shared/logger.mjs';
import { isAllowlisted } from '../../config/allowlist.mjs';
import { buildResumeCommand } from '../slack/message-formatter.mjs';
import { getWorkspaceRuntimeConfig } from '../../config/config.mjs';
import { getThread } from './thread-store.mjs';
import { resolveWorkspaceForChannel } from '../../config/workspace-config.mjs';
import { spawnRestartNotifier, switchDefaultEngine } from '../../runtime/engine-switcher.mjs';

const logger = createLogger('handler-resume-reveal');

/**
 * Bolt app に完了メッセージ右上メニューのアクションハンドラを登録する。
 */
export function registerResumeRevealAction(app) {
  const handler = async ({ ack, body, client }) => {
    await ack();
    if (!isAllowlisted(body.user?.id)) return;
    const action = body.actions?.[0];
    const raw = action?.selected_option?.value || action?.value;
    if (!raw) return;

    if (raw === 'switch_engine') {
      await handleSwitchEngine({ body, client });
      return;
    }

    const { engine, sessionId } = parseResumeValue(raw);
    const threadTs = body.message?.thread_ts || body.message?.ts;
    let cwd;
    try {
      const workspaceId = getThread(body.channel.id, threadTs)?.workspaceId;
      if (workspaceId) {
        cwd = resolveWorkspaceForChannel({
          normalizedConfig: getWorkspaceRuntimeConfig(),
          channelId: body.channel.id,
          pinnedWorkspaceId: workspaceId,
        }).cwd;
      }
    } catch (error) {
      logger.warn('Failed to resolve workspace for resume command; omitting cwd', { error: error.message });
    }
    const cmd = buildResumeCommand({ engine, cwd, sessionId });
    try {
      await client.chat.postEphemeral({
        channel: body.channel.id,
        user: body.user.id,
        // ボタンのあるメッセージのスレッド内に出す（スレッド外メッセージは ts 自身がスレッド親）
        thread_ts: body.message?.thread_ts || body.message?.ts,
        text: 'resume コマンド',
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '```\n' + cmd + '\n```' } }],
      });
    } catch (err) {
      logger.warn('Failed to post ephemeral resume command', { error: err.message });
    }
  };

  app.action('result_actions', handler);
  app.action('show_resume', handler);
}

function parseResumeValue(raw) {
  if (raw.startsWith('resume:')) {
    const rest = raw.slice('resume:'.length);
    const colonIdx = rest.indexOf(':');
    return {
      engine: colonIdx > 0 ? rest.slice(0, colonIdx) : 'claude',
      sessionId: colonIdx > 0 ? rest.slice(colonIdx + 1) : rest,
    };
  }

  // 旧形式: "engine:sessionId"。さらに古い value 直書きは claude の sessionId として扱う。
  const colonIdx = raw.indexOf(':');
  return {
    engine: colonIdx > 0 ? raw.slice(0, colonIdx) : 'claude',
    sessionId: colonIdx > 0 ? raw.slice(colonIdx + 1) : raw,
  };
}

async function handleSwitchEngine({ body, client }) {
  try {
    const result = await switchDefaultEngine({ restart: false });
    const channel = body.channel.id;
    const user = body.user.id;
    const threadTs = body.message?.thread_ts || body.message?.ts;
    await client.chat.postEphemeral({
      channel,
      user,
      thread_ts: threadTs,
      text: `engine を ${result.nextEngine} に切り替えました`,
      blocks: [{
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `🔁 engine切替: \`${result.previousEngine} → ${result.nextEngine}\`\nlistenerを再起動します`,
        },
      }],
    });
    spawnRestartNotifier({
      channel,
      user,
      threadTs,
      previousEngine: result.previousEngine,
      nextEngine: result.nextEngine,
    });
  } catch (err) {
    logger.warn('Failed to switch engine', { error: err.message });
    await client.chat.postEphemeral({
      channel: body.channel.id,
      user: body.user.id,
      thread_ts: body.message?.thread_ts || body.message?.ts,
      text: 'engine 切替に失敗しました',
      blocks: [{
        type: 'section',
        text: { type: 'mrkdwn', text: `❌ engine切替に失敗しました\n\`${err.message}\`` },
      }],
    });
  }
}
