import { describe, expect, it, vi } from 'vitest';
import { runWorkspaceExecution } from '../../lib/agent/workspace/workspace-execution.mjs';

describe('runWorkspaceExecution', () => {
  it('acquires a lease, starts heartbeat, runs once, and always releases', async () => {
    const events = [];
    const lease = {
      startHeartbeat: vi.fn(() => events.push('heartbeat')),
      stopHeartbeat: vi.fn(),
      release: vi.fn(() => events.push('release')),
    };
    const acquireLease = vi.fn(async () => { events.push('acquire'); return lease; });
    const logger = { info: vi.fn() };

    const value = await runWorkspaceExecution('assistant', async () => {
      events.push('run');
      return 42;
    }, { acquireLease, logger, executionKey: 'C_ONE:1.000001' });

    expect(value).toBe(42);
    expect(events).toEqual(['acquire', 'heartbeat', 'run', 'release']);
    expect(logger.info).toHaveBeenCalledWith('Workspace execution started', {
      workspaceId: 'assistant', executionKey: 'C_ONE:1.000001',
    });
  });

  it('notifies the requester when the lease is not available right away', async () => {
    const lease = { startHeartbeat: vi.fn(), stopHeartbeat: vi.fn(), release: vi.fn() };
    const acquireLease = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(lease), 20)));
    const onWaiting = vi.fn();

    await runWorkspaceExecution('assistant', async () => 'done', {
      acquireLease, onWaiting, waitNoticeMs: 1,
    });

    expect(onWaiting).toHaveBeenCalledTimes(1);
  });

  it('notifies while a previous run in the same workspace is still going', async () => {
    const lease = { startHeartbeat: vi.fn(), stopHeartbeat: vi.fn(), release: vi.fn() };
    const acquireLease = vi.fn(async () => lease);
    const onWaiting = vi.fn();

    const first = runWorkspaceExecution('queued', () => new Promise((resolve) => setTimeout(resolve, 20)), { acquireLease });
    const second = runWorkspaceExecution('queued', async () => 'done', { acquireLease, onWaiting, waitNoticeMs: 1 });
    await Promise.all([first, second]);

    expect(onWaiting).toHaveBeenCalledTimes(1);
  });

  it('stays silent when the lease is available right away', async () => {
    const lease = { startHeartbeat: vi.fn(), stopHeartbeat: vi.fn(), release: vi.fn() };
    const onWaiting = vi.fn();

    await runWorkspaceExecution('assistant', async () => 'done', {
      acquireLease: vi.fn(async () => lease), onWaiting, waitNoticeMs: 50,
    });

    expect(onWaiting).not.toHaveBeenCalled();
  });

  it('runs the agent even when the waiting notice fails', async () => {
    const lease = { startHeartbeat: vi.fn(), stopHeartbeat: vi.fn(), release: vi.fn() };
    const acquireLease = vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(lease), 20)));
    const logger = { info: vi.fn(), warn: vi.fn() };

    const value = await runWorkspaceExecution('assistant', async () => 'done', {
      acquireLease, logger, waitNoticeMs: 1,
      onWaiting: async () => { throw new Error('slack down'); },
    });

    expect(value).toBe('done');
    expect(logger.warn).toHaveBeenCalledWith('Failed to notify workspace waiting', expect.objectContaining({ error: 'slack down' }));
  });

  it('does not start an agent after the waiting request was aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const runOnce = vi.fn();

    await expect(runWorkspaceExecution('assistant', runOnce, {
      signal: controller.signal,
      acquireLease: vi.fn(),
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(runOnce).not.toHaveBeenCalled();
  });
});
