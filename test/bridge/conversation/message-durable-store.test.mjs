import { describe, it, expect, vi, beforeEach } from 'vitest';

const { logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readFileSync: vi.fn(), writeFileSync: vi.fn(), renameSync: vi.fn() };
});

vi.mock('../../../lib/config/config.mjs', () => ({
  AUTHORIZED_USER: 'UOWNER',
  APPROVAL_CHANNEL: 'CAPPROVAL',
  DEFAULT_CHANNEL: 'CDEDICATED',
  MENTION_NOTIFY_EXCLUDE: new Set(),
  defaults: { engine: 'codex' },
}));

vi.mock('../../../lib/config/runtime-channel-gate.mjs', () => ({
  isMessageChannelAllowed: vi.fn(() => true),
}));

vi.mock('../../../lib/config/allowlist.mjs', () => ({
  isAllowlisted: vi.fn(() => true),
}));

vi.mock('../../../lib/shared/logger.mjs', () => ({
  createLogger: vi.fn(() => logger),
}));

vi.mock('../../../lib/bridge/conversation/executor.mjs', () => ({
  executeInThread: vi.fn(),
}));
vi.mock('../../../lib/bridge/conversation/direct-receipt-store.mjs', () => ({
  directReceiptStore: {
    get: vi.fn(),
    save: vi.fn(),
    delete: vi.fn(),
  },
}));


const fsMod = await import('fs');
const executor = await import('../../../lib/bridge/conversation/executor.mjs');
const { directReceiptStore } = await import('../../../lib/bridge/conversation/direct-receipt-store.mjs');
const { handleMessage } = await import('../../../lib/bridge/conversation/message-handler.mjs');

describe('durable completion storage boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsMod.readFileSync.mockReset();

  });

  it('prefers persisted direct_done over in-memory direct_processing before running Codex', async () => {
    const approvalId = 'C001:1780000000.000200';
    directReceiptStore.get.mockReturnValue({ state: 'direct_done', channel: 'C001', createdAt: Date.now() });

    await expect(handleMessage({
      channel: 'C001',
      ts: '1780000000.000200',
      user: 'UOWNER',
      text: '<@UBOTID> do-not-log-this-slack-text',
    }, {
      requireDurableCompletion: true,
      eventId: 'Ev004',
    })).resolves.toEqual({ status: 'duplicate', approvalId });

    expect(executor.executeInThread).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('Queued message already completed', {
      eventId: 'Ev004',
      approvalId,
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('do-not-log-this-slack-text');
  });
});
