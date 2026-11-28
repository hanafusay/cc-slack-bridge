import { describe, expect, it } from 'vitest';
import { ensureSlackBotToken } from '../../../lib/bridge/slack/slack-bot-token.mjs';

describe('ensureSlackBotToken', () => {
  it('環境変数のtokenだけを使い、未設定ならundefinedを返す', async () => {
    await expect(ensureSlackBotToken({ env: { SLACK_BOT_TOKEN: ' xoxb-existing-token ' } })).resolves.toBe('xoxb-existing-token');
    await expect(ensureSlackBotToken({ env: {} })).resolves.toBeUndefined();
  });
});
