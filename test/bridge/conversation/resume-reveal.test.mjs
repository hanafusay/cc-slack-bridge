import { describe, it, expect, vi } from 'vitest';
vi.mock('../../../lib/config/allowlist.mjs', () => ({ isAllowlisted: id => id === 'U1' }));

const { mockSpawnRestartNotifier, mockSwitchDefaultEngine, mockGetThread, mockResolveWorkspace } = vi.hoisted(() => ({
  mockSpawnRestartNotifier: vi.fn(),
  mockSwitchDefaultEngine: vi.fn(),
  mockGetThread: vi.fn().mockReturnValue(null),
  mockResolveWorkspace: vi.fn().mockReturnValue({ cwd: '/workspace/from-thread' }),
}));


vi.mock('../../../lib/bridge/conversation/thread-store.mjs', () => ({
  getThread: (...args) => mockGetThread(...args),
}));
vi.mock('../../../lib/config/config.mjs', () => ({
  getWorkspaceRuntimeConfig: () => ({ runtime: true }),
}));
vi.mock('../../../lib/config/workspace-config.mjs', () => ({
  resolveWorkspaceForChannel: (...args) => mockResolveWorkspace(...args),
  WorkspaceRouteRejectedError: class WorkspaceRouteRejectedError extends Error {},
}));

vi.mock('../../../lib/runtime/engine-switcher.mjs', () => ({
  spawnRestartNotifier: mockSpawnRestartNotifier,
  switchDefaultEngine: mockSwitchDefaultEngine,
}));

import { registerResumeRevealAction } from '../../../lib/bridge/conversation/resume-reveal.mjs';

function capture() {
  let handler;
  const app = { action: (id, fn) => { if (id === 'result_actions') handler = fn; } };
  registerResumeRevealAction(app);
  return () => handler;
}

describe('registerResumeRevealAction', () => {
  it('rejects a non-allowlisted user before revealing a session or switching the engine', async () => {
    const getHandler = capture();
    const postEphemeral = vi.fn();
    mockSwitchDefaultEngine.mockClear();
    await getHandler()({ ack: vi.fn(), body: { user: { id: 'UNAUTHORIZED' }, actions: [{ value: 'switch_engine' }] }, client: { chat: { postEphemeral } } });
    expect(postEphemeral).not.toHaveBeenCalled();
    expect(mockSwitchDefaultEngine).not.toHaveBeenCalled();
  });
  it('overflow 選択で selected_option.value のコマンドを本人に ephemeral で出す', async () => {
    const getHandler = capture();
    const ack = vi.fn().mockResolvedValue(undefined);
    const postEphemeral = vi.fn().mockResolvedValue({});
    const body = {
      channel: { id: 'C1' }, user: { id: 'U1' },
      message: { ts: 't1', thread_ts: 'th1' },
      actions: [{ selected_option: { value: 'resume:codex:019-session' } }],
    };
    await getHandler()({ ack, body, client: { chat: { postEphemeral } } });

    expect(ack).toHaveBeenCalled();
    const arg = postEphemeral.mock.calls[0][0];
    expect(arg.channel).toBe('C1');
    expect(arg.user).toBe('U1');
    expect(arg.thread_ts).toBe('th1');
    expect(arg.blocks[0].text.text).toContain('tmux new-session -As codex-019-sess');
    expect(arg.blocks[0].text.text).not.toContain('cd /Users/');
    expect(arg.blocks[0].text.text.startsWith('```')).toBe(true);
  });

  it('threadに記録したworkspaceのcwdをresumeコマンドへ使う', async () => {
    mockGetThread.mockReturnValueOnce({ workspaceId: 'workspace-a' });
    const getHandler = capture();
    const postEphemeral = vi.fn().mockResolvedValue({});
    const body = {
      channel: { id: 'C1' }, user: { id: 'U1' },
      message: { ts: 't1', thread_ts: 'th1' },
      actions: [{ selected_option: { value: 'resume:codex:019-session' } }],
    };
    await getHandler()({ ack: vi.fn(), body, client: { chat: { postEphemeral } } });
    expect(mockResolveWorkspace).toHaveBeenCalledWith(expect.objectContaining({ pinnedWorkspaceId: 'workspace-a' }));
    expect(postEphemeral.mock.calls[0][0].blocks[0].text.text).toContain('cd /workspace/from-thread && codex resume 019-session');
  });

  it('ボタン形式(value 直)でも後方互換で動く', async () => {
    const getHandler = capture();
    const postEphemeral = vi.fn().mockResolvedValue({});
    const body = {
      channel: { id: 'C1' }, user: { id: 'U1' }, message: { ts: 't1' },
      actions: [{ value: 'cmd-from-button' }],
    };
    await getHandler()({ ack: vi.fn(), body, client: { chat: { postEphemeral } } });
    expect(postEphemeral.mock.calls[0][0].blocks[0].text.text).toContain('cmd-from-button');
  });

  it('スレッド外メッセージでは message.ts をスレッド親に使う', async () => {
    const getHandler = capture();
    const postEphemeral = vi.fn().mockResolvedValue({});
    const body = {
      channel: { id: 'C1' }, user: { id: 'U1' },
      message: { ts: 't-top' }, // thread_ts なし
      actions: [{ value: 'cmd' }],
    };
    await getHandler()({ ack: vi.fn(), body, client: { chat: { postEphemeral } } });
    expect(postEphemeral.mock.calls[0][0].thread_ts).toBe('t-top');
  });

  it('switch_engine を選ぶと defaults.engine を反転して listener 再起動結果を本人に出す', async () => {
    mockSwitchDefaultEngine.mockResolvedValueOnce({ previousEngine: 'codex', nextEngine: 'claude' });
    const getHandler = capture();
    const postEphemeral = vi.fn().mockResolvedValue({});
    const body = {
      channel: { id: 'C1' }, user: { id: 'U1' },
      message: { ts: 't1', thread_ts: 'th1' },
      actions: [{ selected_option: { value: 'switch_engine' } }],
    };

    await getHandler()({ ack: vi.fn(), body, client: { chat: { postEphemeral } } });

    expect(mockSwitchDefaultEngine).toHaveBeenCalledWith({ restart: false });
    const arg = postEphemeral.mock.calls[0][0];
    expect(arg.thread_ts).toBe('th1');
    expect(arg.text).toContain('claude');
    expect(arg.blocks[0].text.text).toContain('codex → claude');
    expect(arg.blocks[0].text.text).toContain('listenerを再起動します');
    expect(mockSpawnRestartNotifier).toHaveBeenCalledWith({
      channel: 'C1',
      user: 'U1',
      threadTs: 'th1',
      previousEngine: 'codex',
      nextEngine: 'claude',
    });
  });

  it('value が無ければ何もしない', async () => {
    const getHandler = capture();
    const ack = vi.fn().mockResolvedValue(undefined);
    const postEphemeral = vi.fn();
    await getHandler()({ ack, body: { actions: [{}] }, client: { chat: { postEphemeral } } });
    expect(ack).toHaveBeenCalled();
    expect(postEphemeral).not.toHaveBeenCalled();
  });
});
