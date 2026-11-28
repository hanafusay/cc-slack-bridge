import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  getThreadReplies: vi.fn(),
  getBotUserId: vi.fn(),
  getUserName: vi.fn(),
  getChannelName: vi.fn(),
}));

import { buildBotSystemPrompt, buildFullPrompt } from '../../../lib/bridge/conversation/prompt-builder.mjs';
import { loadBotProfile, restoreBotProfileSnapshot, serializeBotProfileSnapshot } from '../../../lib/config/bot-profile.mjs';
import { getChannelName } from '../../../lib/bridge/slack/slack-notify.mjs';
import { join } from 'node:path';

const repoRoot = join(import.meta.dirname, '..', '..', '..');

describe('buildBotSystemPrompt', () => {
  beforeEach(() => {
    getChannelName.mockResolvedValue('test-channel');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });







  it.each(['darwin', 'LINUX', 'unexpected'])('rejects invalid configured platform %s before building a default profile', async (platform) => {
    vi.stubEnv('CC_SLACK_BRIDGE_PLATFORM', platform);

    await expect(buildFullPrompt({ content: 'hello', channel: 'C1', userName: 'test user' }))
      .rejects.toThrow(/platform/i);
  });

  it('uses stored persona text when a delayed approval restores its profile snapshot', () => {
    const original = loadBotProfile({ profileId: 'gal', platform: 'macos', repoRoot });
    const restored = restoreBotProfileSnapshot(serializeBotProfileSnapshot(original));

    const prompt = buildBotSystemPrompt({ botProfile: restored });

    expect(prompt).toContain(restored.personaText);
  });
});
