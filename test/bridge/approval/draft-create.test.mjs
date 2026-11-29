import { describe, expect, it, vi } from 'vitest';
const execute = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock('../../../lib/config/allowlist.mjs', () => ({ isAllowlisted: id => id === 'U_ALLOWED_FIXTURE' }));
vi.mock('../../../lib/bridge/conversation/execute-and-reply.mjs', () => ({ executeAndReply: execute }));
vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({ updateMessage: vi.fn().mockResolvedValue({}) }));
vi.mock('../../../lib/bridge/slack/block-kit.mjs', () => ({ updateButtonState: () => [] }));
vi.mock('../../../lib/config/config.mjs', () => ({
  defaults: {},
  getWorkspaceRuntimeConfig: () => ({
    enginePolicy: {
      engine: 'claude', claudeModel: 'base-model', listenerClaudeModel: 'listener-model',
      codexModel: 'codex-model', codexReasoningEffort: 'high', timeoutMinutes: 12, maxTurns: 34,
    },
  }),
}));
vi.mock('../../../lib/config/workspace-config.mjs', () => ({
  resolveWorkspaceForExecution: () => ({ workspaceId: 'assistant', cwd: '/workspace/assistant' }),
}));
import { registerDraftCreateAction } from '../../../lib/bridge/approval/draft-create.mjs';
describe('draft action authorization', () => {
  it('does not execute or inspect the payload for a non-allowlisted user', async () => {
    let handler;
    registerDraftCreateAction({ action: (_, fn) => { handler = fn; } }, {
      executeAndReply: execute,
      engineExecutionOptions: policy => ({
        engine: policy.engine,
        claudeModel: policy.listenerClaudeModel,
        codexModel: policy.codexModel,
        codexReasoningEffort: policy.codexReasoningEffort,
        timeoutMinutes: policy.timeoutMinutes,
        maxTurns: policy.maxTurns,
      }),
    });
    execute.mockClear();
    await handler({ ack: vi.fn(), body: { user: { id: 'U_UNAUTHORIZED_FIXTURE' } } });
    expect(execute).not.toHaveBeenCalled();
  });
  it('retains draft execution for an allowlisted user', async () => {
    let handler;
    registerDraftCreateAction({ action: (_, fn) => { handler = fn; } }, {
      executeAndReply: execute,
      engineExecutionOptions: policy => ({
        engine: policy.engine,
        claudeModel: policy.listenerClaudeModel,
        codexModel: policy.codexModel,
        codexReasoningEffort: policy.codexReasoningEffort,
        timeoutMinutes: policy.timeoutMinutes,
        maxTurns: policy.maxTurns,
      }),
    });
    execute.mockClear();
    await handler({ ack: vi.fn(), body: { user: { id: 'U_ALLOWED_FIXTURE' }, channel: { id: 'C_FIXTURE' }, message: { ts: '1.1', blocks: [] }, actions: [{ value: 'C_FIXTURE:1.1' }] } });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0]).toMatchObject({
      workspaceId: 'assistant',
      cwd: '/workspace/assistant',
      claudeModel: 'listener-model',
      engine: 'claude',
      codexModel: 'codex-model',
      codexReasoningEffort: 'high',
      timeoutMinutes: 12,
      maxTurns: 34,
    });
  });
});
