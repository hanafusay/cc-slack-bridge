import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  postBlockKit: vi.fn().mockResolvedValue({ ts: '1234.5678' }),
  joinPublicChannel: vi.fn().mockResolvedValue({}),
  updateMessage: vi.fn().mockResolvedValue({}),
}));

vi.mock('../../../lib/bridge/slack/block-kit.mjs', () => ({
  replaceActionsWithText: vi.fn().mockReturnValue([]),
}));

const { postReplyWithRetry } = await import('../../../lib/bridge/slack/reply-poster.mjs');
const { postBlockKit, joinPublicChannel, updateMessage } = await import('../../../lib/bridge/slack/slack-notify.mjs');

const testBlocks = [{ type: 'section', text: { type: 'mrkdwn', text: 'test' } }];

describe('postReplyWithRetry', () => {
  beforeEach(() => vi.clearAllMocks());

  it('正常系 → postBlockKit成功、true返す', async () => {
    const result = await postReplyWithRetry({
      channel: 'C_GENERAL',
      blocks: testBlocks,
      fallbackText: 'test',
      threadTs: '99.001',
    });
    expect(result).toBe(true);
    expect(postBlockKit).toHaveBeenCalledWith('C_GENERAL', testBlocks, 'test', { thread_ts: '99.001' });
  });

  it('not_in_channel → join → リトライ成功 → true', async () => {
    postBlockKit
      .mockRejectedValueOnce({ code: 'not_in_channel' })
      .mockResolvedValueOnce({ ts: '1234.5678' });

    const result = await postReplyWithRetry({
      channel: 'C_GENERAL',
      blocks: testBlocks,
      fallbackText: 'test',
      threadTs: '99.001',
    });
    expect(joinPublicChannel).toHaveBeenCalledWith('C_GENERAL');
    expect(result).toBe(true);
  });

  it('not_in_channel → join失敗 → failureContext更新 → false', async () => {
    postBlockKit.mockRejectedValueOnce({ code: 'not_in_channel' });
    joinPublicChannel.mockRejectedValueOnce(new Error('cannot join'));

    const result = await postReplyWithRetry({
      channel: 'C_GENERAL',
      blocks: testBlocks,
      fallbackText: 'test',
      failureText: '⚠️ ギャル、このチャンネルには参加できなかったよ。',
      failureContext: {
        triggerChannel: 'CAPPROVAL',
        triggerTs: 'MSG_TS',
        originalBlocks: [{ type: 'actions' }],
      },
    });
    expect(result).toBe(false);
    const { replaceActionsWithText } = await import('../../../lib/bridge/slack/block-kit.mjs');
    expect(replaceActionsWithText).toHaveBeenCalledWith(
      [{ type: 'actions' }],
      '⚠️ ギャル、このチャンネルには参加できなかったよ。',
    );
    expect(updateMessage).toHaveBeenCalled();
  });

  it('その他のエラー → re-throw', async () => {
    postBlockKit.mockRejectedValueOnce(new Error('unknown error'));

    await expect(
      postReplyWithRetry({ channel: 'C_GENERAL', blocks: testBlocks, fallbackText: 'test' })
    ).rejects.toThrow('unknown error');
  });
});
