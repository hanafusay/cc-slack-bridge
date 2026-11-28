import { describe, it, expect, vi, beforeEach } from 'vitest';
import { loadBotProfile } from '../../../lib/config/bot-profile.mjs';
import { join } from 'node:path';

vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  getUserName: vi.fn().mockResolvedValue('Taro Example/架空 太郎(例)'),
  getChannelName: vi.fn().mockResolvedValue('some-channel'),
  postBlockKit: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock('../../../lib/bridge/approval/approval-store.mjs', () => ({
  savePendingApproval: vi.fn(),
}));

vi.mock('../../../lib/config/config.mjs', () => ({
  APPROVAL_CHANNEL: 'C_APPROVAL',
  defaults: { botProfile: 'assistant' },
}));

const { sendApprovalRequest } = await import('../../../lib/bridge/approval/mention-notify.mjs');
const { postBlockKit } = await import('../../../lib/bridge/slack/slack-notify.mjs');
const { savePendingApproval } = await import('../../../lib/bridge/approval/approval-store.mjs');

describe('sendApprovalRequest', () => {
  beforeEach(() => vi.clearAllMocks());

  it('トップレベルのメンション通知に元メッセージURLを含める', async () => {
    await sendApprovalRequest({
      message: { user: 'U_REQUESTER', ts: '1700000000.000001' },
      channel: 'C0EXAMPLE07',
      mentionContent: '確認お願いします',
      mentionType: 'owner',
    });

    const blocks = postBlockKit.mock.calls[0][1];
    expect(blocks[0].text.text).toContain('<https://example.slack.com/archives/C0EXAMPLE07/p1700000000000001|元スレッド>');
  });

  it('スレッド返信のメンション通知に返信位置へ飛べるURLを含める', async () => {
    await sendApprovalRequest({
      message: { user: 'U_REQUESTER', ts: '1700000001.000001', thread_ts: '1700000000.000001' },
      channel: 'C0EXAMPLE07',
      mentionContent: '追加で確認お願いします',
      mentionType: 'owner',
    });

    const blocks = postBlockKit.mock.calls[0][1];
    expect(blocks[0].text.text).toContain(
      '<https://example.slack.com/archives/C0EXAMPLE07/p1700000001000001?thread_ts=1700000000.000001&cid=C0EXAMPLE07|元スレッド>',
    );
  });

  it('galスナップショットの表示名と通知emojiを使う', async () => {
    const botProfile = loadBotProfile({
      profileId: 'gal',
      platform: 'macos',
      repoRoot: join(import.meta.dirname, '..', '..', '..'),
    });

    await sendApprovalRequest({
      message: { user: 'U_REQUESTER', ts: '1700000002.000001' },
      channel: 'C0EXAMPLE07',
      mentionContent: '確認お願いします',
      mentionType: 'assistant',
      botProfile,
    });

    expect(postBlockKit.mock.calls[0][2]).toContain('ギャル');
    expect(postBlockKit.mock.calls[0][1][0].text.text).toContain('✨');
    expect(savePendingApproval).toHaveBeenCalledWith(
      'C0EXAMPLE07:1700000002.000001',
      expect.objectContaining({
        botProfileSnapshot: expect.objectContaining({
          snapshotVersion: 1,
          profile: expect.objectContaining({ id: 'gal' }),
        }),
      }),
    );
  });

  it('承認待ちデータへ受付時のworkspaceとengine snapshotを保存する', async () => {
    const executionSnapshot = {
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
      enginePolicy: { engine: 'codex', streaming: true },
    };

    await sendApprovalRequest({
      message: { user: 'U_REQUESTER', ts: '1700000003.000001' },
      channel: 'C0EXAMPLE07',
      mentionContent: '確認お願いします',
      mentionType: 'owner',
      executionSnapshot,
    });

    expect(savePendingApproval).toHaveBeenCalledWith(
      'C0EXAMPLE07:1700000003.000001',
      expect.objectContaining({ executionSnapshot }),
    );
  });
});
