import { beforeEach, describe, expect, it, vi } from 'vitest';

const { executeAndReply } = vi.hoisted(() => ({ executeAndReply: vi.fn() }));

vi.mock('../../../lib/bridge/conversation/execute-and-reply.mjs', () => ({ executeAndReply }));
vi.mock('../../../lib/config/config.mjs', () => ({
  defaults: {
    cwd: '/legacy/default',
    engine: 'codex',
    listenerClaudeModel: 'sonnet',
    streaming: true,
  },
}));
vi.mock('../../../lib/shared/logger.mjs', () => ({
  createLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
}));

const { executeInThread } = await import('../../../lib/bridge/conversation/executor.mjs');

describe('executeInThread workspace snapshot', () => {
  beforeEach(() => {
    executeAndReply.mockReset();
    executeAndReply.mockResolvedValue({ sessionId: 'session', threadTs: 'thread' });
  });

  it('uses the resolved cwd and workspace ID instead of defaults.cwd', async () => {
    await executeInThread({
      prompt: 'status',
      channel: 'C1',
      threadTs: 'T1',
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
      loggerName: 'test',
      botProfile: { profile: { id: 'gal' } },
    });

    expect(executeAndReply).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
    }));
    expect(executeAndReply).not.toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/legacy/default',
    }));
  });

  it('uses one request engine policy snapshot instead of rereading defaults', async () => {
    const enginePolicy = {
      engine: 'claude',
      claudeModel: 'opus',
      listenerClaudeModel: 'sonnet',
      codexModel: 'gpt-snapshot',
      codexReasoningEffort: 'high',
      streaming: false,
      timeoutMinutes: 42,
      maxTurns: 17,
    };

    await executeInThread({
      prompt: 'status', channel: 'C1', threadTs: 'T1', userId: 'U1',
      workspaceId: 'assistant', cwd: '/workspaces/assistant', enginePolicy,
      loggerName: 'test', botProfile: { profile: { id: 'assistant' } },
    });

    expect(executeAndReply).toHaveBeenCalledWith(expect.objectContaining({
      engine: 'claude',
      claudeModel: 'sonnet',
      codexModel: 'gpt-snapshot',
      codexReasoningEffort: 'high',
      streaming: false,
      timeoutMinutes: 42,
      maxTurns: 17,
    }));
  });
});
