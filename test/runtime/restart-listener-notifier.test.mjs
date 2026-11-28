import { describe, expect, it, vi } from 'vitest';
import { notifyListenerRestart } from '../../lib/runtime/restart-listener-notifier.mjs';
import { ensureSlackBotToken } from '../../lib/bridge/slack/slack-bot-token.mjs';

const payload = {
  channel: 'C1',
  user: 'U1',
  threadTs: 'T1',
  previousEngine: 'claude',
  nextEngine: 'codex',
};

describe('notifyListenerRestart', () => {
  it('token取得失敗時はlistener再起動もSlack呼び出しもせず、秘密をログへ出さない', async () => {
    const secret = 'xoxb-secret-from-fetch-failure';
    const ensureSlackBotToken = vi.fn().mockRejectedValue(new Error(secret));
    const restartListener = vi.fn();
    const postEphemeral = vi.fn();
    const logger = { error: vi.fn() };

    await expect(notifyListenerRestart({
      payload,
      ensureSlackBotToken,
      restartListener,
      postEphemeral,
      logger,
    })).resolves.toEqual({ ok: false, reason: 'token-unavailable' });

    expect(restartListener).not.toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(secret);
  });


});
