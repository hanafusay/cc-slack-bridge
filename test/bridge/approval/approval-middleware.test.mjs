import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../lib/config/config.mjs', () => ({
  AUTHORIZED_USER: 'UOWNER',
}));

vi.mock('../../../lib/bridge/approval/approval-store.mjs', () => ({
  getPendingApproval: vi.fn(),
}));

vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  updateMessage: vi.fn().mockResolvedValue({}),
}));

const { withApprovalContext } = await import('../../../lib/bridge/approval/approval-middleware.mjs');
const { getPendingApproval } = await import('../../../lib/bridge/approval/approval-store.mjs');
const { updateMessage } = await import('../../../lib/bridge/slack/slack-notify.mjs');

function makeBody(userId = 'UOWNER') {
  return {
    user: { id: userId },
    channel: { id: 'CAPPROVAL' },
    message: { ts: 'MSG_TS', blocks: [] },
    actions: [{ value: 'APR1' }],
  };
}

describe('withApprovalContext', () => {
  beforeEach(() => vi.clearAllMocks());

  it('未認可ユーザー → handler呼ばれない', async () => {
    const handler = vi.fn();
    const wrapped = withApprovalContext('test', handler);
    await wrapped({ ack: vi.fn(), body: makeBody('UUNAUTHORIZED') });
    expect(handler).not.toHaveBeenCalled();
  });

  it('期限切れ（pending=null） → 期限切れメッセージ、handler呼ばれない', async () => {
    getPendingApproval.mockReturnValueOnce(null);
    const handler = vi.fn();
    const wrapped = withApprovalContext('test', handler);
    await wrapped({ ack: vi.fn(), body: makeBody() });
    expect(updateMessage).toHaveBeenCalledWith('CAPPROVAL', 'MSG_TS', '⏰ この承認リクエストは期限切れです。');
    expect(handler).not.toHaveBeenCalled();
  });

  it('正常系 → handler に ctx を渡す', async () => {
    const pending = { originalChannel: 'C_GENERAL' };
    getPendingApproval.mockReturnValueOnce(pending);
    const handler = vi.fn();
    const wrapped = withApprovalContext('test', handler);
    await wrapped({ ack: vi.fn(), body: makeBody() });
    expect(handler).toHaveBeenCalledWith({
      body: expect.any(Object),
      approvalId: 'APR1',
      pending,
      triggerChannel: 'CAPPROVAL',
      triggerTs: 'MSG_TS',
    });
  });

  it('requireApproval:false → pending取得スキップ', async () => {
    const handler = vi.fn();
    const wrapped = withApprovalContext('test', { requireApproval: false }, handler);
    await wrapped({ ack: vi.fn(), body: makeBody() });
    expect(getPendingApproval).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({ pending: null })
    );
  });
});
