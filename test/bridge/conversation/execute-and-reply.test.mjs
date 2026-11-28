/**
 * test/bridge/conversation/execute-and-reply.test.mjs — engine 透過・不整合ガード・isResumeError 拡張
 *
 * Slack API・CLI は呼ばない（runSkill / slack-notify / store を全てモック）。
 * - engine / codexModel / codexReasoningEffort が runSkill に透過される
 * - エンジン不整合（getThread.engine ≠ 現 engine）のとき sessionId を捨てて新規実行
 * - codex の resume 失敗（subtype==='resume_error'）で新規再実行にフォールバック
 * - saveThread に engine が記録される
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { loadBotProfile } from '../../../lib/config/bot-profile.mjs';
import { join } from 'node:path';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../../lib/shared/logger.mjs', () => ({
  createLogger: () => mockLogger,
}));

const mockRunSkill = vi.fn();
vi.mock('../../../lib/agent/skill-runner.mjs', () => ({
  runSkill: (...args) => mockRunSkill(...args),
}));

const mockAddReaction = vi.fn().mockResolvedValue(undefined);
const mockRemoveReaction = vi.fn().mockResolvedValue(undefined);
const mockUploadFiles = vi.fn().mockResolvedValue({
  fileIds: ['F1'],
  messageTs: 'final-file-ts',
  threadTs: 'T1',
});
const mockDeleteMessage = vi.fn().mockResolvedValue(undefined);
vi.mock('../../../lib/bridge/slack/slack-notify.mjs', () => ({
  postMessage: vi.fn().mockResolvedValue({ ts: 'ts1' }),
  postBlockKit: vi.fn().mockResolvedValue({ ts: 'progress-ts' }),
  replyInThread: vi.fn().mockResolvedValue(undefined),
  updateMessage: vi.fn().mockResolvedValue(undefined),
  uploadFiles: (...args) => mockUploadFiles(...args),
  deleteMessage: (...args) => mockDeleteMessage(...args),
  addReaction: (...a) => mockAddReaction(...a),
  removeReaction: (...a) => mockRemoveReaction(...a),
}));

const mockNotifyMacOS = vi.fn();
vi.mock('../../../lib/runtime/failure-notify.mjs', () => ({
  notifyMacOS: (...a) => mockNotifyMacOS(...a),
}));

const mockSaveThread = vi.fn();
const mockRemoveThread = vi.fn();
const mockClearEngineSession = vi.fn();
const mockGetThread = vi.fn().mockReturnValue(null);
vi.mock('../../../lib/bridge/conversation/thread-store.mjs', () => ({
  saveThread: (...a) => mockSaveThread(...a),
  removeThread: (...a) => mockRemoveThread(...a),
  clearEngineSession: (...a) => mockClearEngineSession(...a),
  getThread: (...a) => mockGetThread(...a),
}));

vi.mock('../../../lib/bridge/slack/message-formatter.mjs', () => ({
  formatProgressBlocks: vi.fn().mockReturnValue([]),
  formatFinalBlocks: vi.fn().mockReturnValue([]),
  formatStopStreamBlocks: vi.fn().mockReturnValue([{ type: 'divider' }]),
  formatRebuildBlocks: vi.fn().mockReturnValue([{ type: 'context' }]),
  // formatRebuildBlocks（完了時の組み直し）と区別できる形にしておく。
  // フォールバック経路の rebuild だけを識別するテストで使う。
  formatFallbackProgressBlocks: vi.fn().mockReturnValue([{ type: 'fallback-context' }]),
}));

const { executeAndReply } = await import('../../../lib/bridge/conversation/execute-and-reply.mjs');
const { formatFinalBlocks, formatStopStreamBlocks, formatRebuildBlocks, formatFallbackProgressBlocks } = await import('../../../lib/bridge/slack/message-formatter.mjs');
const { postBlockKit, updateMessage, replyInThread } = await import('../../../lib/bridge/slack/slack-notify.mjs');

/** enqueue の Promise チェーンを最後まで解決させる（マイクロタスクを掃く）。 */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * createStreamReply の差し替え（streamFactory）。呼ばれた履歴を検査できるようにする。
 */
function makeStreamFactory(overrides = {}) {
  const stream = {
    start: vi.fn().mockResolvedValue(undefined),
    progress: vi.fn().mockResolvedValue(undefined),
    record: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    rebuild: vi.fn().mockResolvedValue(true),
    toolCount: vi.fn().mockReturnValue(3),
    textLog: vi.fn().mockReturnValue(['中間結果です', '完了しました']),
    cardBlock: vi.fn().mockReturnValue({ type: 'task_card', task_id: 't0' }),
    messageTs: vi.fn().mockReturnValue('stream-ts'),
    ...overrides,
  };
  const factory = vi.fn().mockResolvedValue(stream);
  return { factory, stream };
}

function okResult(overrides = {}) {
  return {
    result: 'done',
    cost: 0,
    durationMs: 100,
    sessionId: 'sess-new',
    numTurns: 1,
    isError: false,
    subtype: 'success',
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSaveThread.mockReset();
  mockGetThread.mockReturnValue(null);
  mockRunSkill.mockResolvedValue(okResult());
  mockUploadFiles.mockReset().mockResolvedValue({
    fileIds: ['F1'],
    messageTs: 'final-file-ts',
    threadTs: 'T1',
  });
  mockDeleteMessage.mockReset().mockResolvedValue(undefined);
});


describe('executeAndReply engine 透過', () => {
  it('engine / codexModel / codexReasoningEffort を runSkill に渡す', async () => {
    await executeAndReply({
      prompt: '/foo',
      channel: 'C1',
      engine: 'codex',
      codexModel: 'gpt-5-codex',
      codexReasoningEffort: 'high',
    });
    const call = mockRunSkill.mock.calls[0][0];
    expect(call.engine).toBe('codex');
    expect(call.codexModel).toBe('gpt-5-codex');
    expect(call.codexReasoningEffort).toBe('high');
  });

  it('current engine sessionだけをchannel-aware ledgerへ保存する', async () => {
    await executeAndReply({ prompt: '/foo', channel: 'C1', engine: 'codex' });
    expect(mockSaveThread).toHaveBeenCalledWith('C1', expect.any(String), expect.objectContaining({
      sessions: { codex: expect.objectContaining({ sessionId: 'sess-new' }) },
    }));
  });

  it('sessionを返す前に失敗したCLIエラーはthread保存で隠さず原因を表示へ渡す', async () => {
    mockRunSkill.mockResolvedValue(okResult({
      result: '',
      sessionId: undefined,
      isError: true,
      subtype: 'error_during_execution',
      errorDetail: 'fixture startup failed',
    }));

    await executeAndReply({ prompt: '/foo', channel: 'C1', threadTs: 'T1', engine: 'codex' });

    expect(mockSaveThread).not.toHaveBeenCalled();
    expect(formatFinalBlocks).toHaveBeenCalledWith(expect.objectContaining({
      isError: true,
      errorDetail: 'fixture startup failed',
    }));
  });

  it('pins the resolved workspace ID in the thread entry', async () => {
    await executeAndReply({
      prompt: '/foo',
      channel: 'C1',
      threadTs: 'T1',
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
    });

    expect(mockSaveThread).toHaveBeenCalledWith('C1', 'T1', expect.objectContaining({
      workspaceId: 'workspace-a',
    }));
    expect(mockRunSkill).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
    }));
  });

  it('engine 未指定なら claude が透過・記録される', async () => {
    await executeAndReply({ prompt: '/foo', channel: 'C1' });
    expect(mockRunSkill.mock.calls[0][0].engine).toBe('claude');
    expect(mockSaveThread.mock.calls[0][2].sessions.claude.sessionId).toBe('sess-new');
  });

  it('codex の実行メタデータを final formatter に渡す', async () => {
    mockRunSkill.mockResolvedValue(okResult({
      model: 'codex-auto',
      effort: 'high',
      rateLimits: {
        primary: {
          used_percent: 13,
          window_minutes: 300,
        },
      },
    }));

    await executeAndReply({ prompt: '/foo', channel: 'C1', engine: 'codex' });

    const call = formatFinalBlocks.mock.calls.at(-1)[0];
    expect(call.engine).toBe('codex');
    expect(call.model).toBe('codex-auto');
    expect(call.effort).toBe('high');
    expect(call.rateLimits.primary.used_percent).toBe(13);
  });
});

describe('executeAndReply エンジン不整合ガード', () => {
  it('callerが選んだCodex sessionを他engineの存在に関係なくresumeする', async () => {
    mockGetThread.mockReturnValue({ sessions: { claude: { sessionId: 'old-claude-sess' }, codex: { sessionId: 'keep-codex' } } });
    await executeAndReply({
      prompt: '/foo',
      channel: 'C1',
      threadTs: 'T1',
      sessionId: 'keep-codex',
      engine: 'codex',
    });
    expect(mockRunSkill).toHaveBeenCalledTimes(1);
    expect(mockRunSkill.mock.calls[0][0].sessionId).toBe('keep-codex');
  });

  it('同一エンジンなら sessionId を維持して resume する', async () => {
    mockGetThread.mockReturnValue({ sessions: { codex: { sessionId: 'keep-sess' } } });
    await executeAndReply({
      prompt: '/foo',
      channel: 'C1',
      threadTs: 'T1',
      sessionId: 'keep-sess',
      engine: 'codex',
    });
    expect(mockRunSkill.mock.calls[0][0].sessionId).toBe('keep-sess');
  });
});

describe('executeAndReply 実行状態リアクション', () => {
  it('一つのgalスナップショットから進捗と開始・完了reactionを選ぶ', async () => {
    const botProfile = loadBotProfile({
      profileId: 'gal',
      platform: 'macos',
      repoRoot: join(import.meta.dirname, '..', '..', '..'),
    });

    await executeAndReply({ prompt: '/foo', channel: 'C1', triggerTs: 'trig-1', botProfile });

    expect(postBlockKit.mock.calls[0][2]).toBeOneOf(botProfile.profile.progress.messages);
    expect(mockAddReaction).toHaveBeenCalledWith('C1', 'trig-1', 'sparkles');
    expect(mockRemoveReaction).toHaveBeenCalledWith('C1', 'trig-1', 'sparkles');
    expect(mockAddReaction).toHaveBeenCalledWith('C1', 'trig-1', 'tada');
  });

  it('triggerTs ありで着手時に 🤖(hourglass_flowing_sand) を付ける', async () => {
    await executeAndReply({ prompt: '/foo', channel: 'C1', triggerTs: 'trig-1' });
    expect(mockAddReaction).toHaveBeenCalledWith('C1', 'trig-1', 'hourglass_flowing_sand');
  });

  it('正常完了で 🤖 を外して ✅(white_check_mark) を付ける', async () => {
    await executeAndReply({ prompt: '/foo', channel: 'C1', triggerTs: 'trig-1' });
    expect(mockRemoveReaction).toHaveBeenCalledWith('C1', 'trig-1', 'hourglass_flowing_sand');
    expect(mockAddReaction).toHaveBeenCalledWith('C1', 'trig-1', 'white_check_mark');
  });

  it('triggerTs なしではリアクションを付けない', async () => {
    await executeAndReply({ prompt: '/foo', channel: 'C1' });
    expect(mockAddReaction).not.toHaveBeenCalled();
    expect(mockRemoveReaction).not.toHaveBeenCalled();
  });

  it('実行が throw したら 🤖 を外して ⚠️(warning) を付ける', async () => {
    mockRunSkill.mockRejectedValueOnce(new Error('boom'));
    await expect(
      executeAndReply({ prompt: '/foo', channel: 'C1', triggerTs: 'trig-1' })
    ).rejects.toThrow('boom');
    expect(mockAddReaction).toHaveBeenCalledWith('C1', 'trig-1', 'warning');
  });
});

describe('executeAndReply 厳格配送の厳格な完了判定', () => {
  it('厳格配送ではagentがエラー結果を返したら最終表示後に失敗として返す', async () => {
    mockRunSkill.mockResolvedValueOnce(okResult({
      isError: true,
      subtype: 'agent_error',
      result: 'agent failed',
    }));

    await expect(executeAndReply({
      prompt: '/foo', channel: 'C1', requireSuccessfulDelivery: true,
    })).rejects.toThrow('Agent execution failed');

    expect(updateMessage).toHaveBeenCalled();
  });

  it('厳格配送ではagent timeoutを成功として返さない', async () => {
    mockRunSkill.mockResolvedValueOnce(okResult({
      isError: true,
      subtype: 'timeout',
      result: 'agent timed out',
    }));

    await expect(executeAndReply({
      prompt: '/foo', channel: 'C1', requireSuccessfulDelivery: true,
    })).rejects.toThrow('Agent execution failed');
  });

  it('厳格配送のagent失敗はSlack本文やtoken相当を共通loggerへ渡さない', async () => {
    const slackBody = 'do-not-log-this-slack-body';
    const tokenLikeValue = 'xoxb-do-not-log-this-token';
    mockRunSkill.mockResolvedValueOnce(okResult({
      isError: true,
      subtype: 'agent_error',
      result: `${slackBody} ${tokenLikeValue}`,
      errorDetail: `${slackBody} ${tokenLikeValue}`,
    }));

    await expect(executeAndReply({
      prompt: '/foo', channel: 'C1', requireSuccessfulDelivery: true,
    })).rejects.toThrow('Agent execution failed');

    expect(mockLogger.error).toHaveBeenCalledWith('Execution failed', expect.objectContaining({
      error: 'Agent execution failed',
    }));
    const logged = JSON.stringify(mockLogger.error.mock.calls);
    expect(logged).not.toContain(slackBody);
    expect(logged).not.toContain(tokenLikeValue);
  });

  it('session IDを成功ログやresume失敗ログへ残さない', async () => {
    const resumeSession = 'secret-resume-session-id';
    mockRunSkill
      .mockResolvedValueOnce(okResult({
        isError: true,
        subtype: 'resume_error',
        sessionId: resumeSession,
      }))
      .mockResolvedValueOnce(okResult({ sessionId: 'secret-new-session-id' }));

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', sessionId: resumeSession,
    });

    const logged = JSON.stringify({
      info: mockLogger.info.mock.calls,
      warn: mockLogger.warn.mock.calls,
      error: mockLogger.error.mock.calls,
    });
    expect(logged).not.toContain(resumeSession);
    expect(logged).not.toContain('secret-new-session-id');
  });

  it('厳格配送のagent失敗を最終表示した後はstreamへ二重の失敗通知をしない', async () => {
    const { factory, stream } = makeStreamFactory();
    mockRunSkill.mockResolvedValueOnce(okResult({
      isError: true,
      subtype: 'agent_error',
      result: 'agent failed',
    }));

    await expect(executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true,
      streamFactory: factory, requireSuccessfulDelivery: true,
    })).rejects.toThrow('Agent execution failed');

    expect(stream.stop).toHaveBeenCalledTimes(1);
    expect(replyInThread).not.toHaveBeenCalled();
  });

  it('厳格配送では最終Slack表示に失敗したら成功として返さない', async () => {
    updateMessage.mockRejectedValueOnce(new Error('Slack final delivery failed'));

    await expect(executeAndReply({
      prompt: '/foo', channel: 'C1', requireSuccessfulDelivery: true,
    })).rejects.toThrow('Slack final delivery failed');
  });

  it('厳格配送ではstreamの停止後に最終表示を届けられなければ成功として返さない', async () => {
    const { factory } = makeStreamFactory({
      stop: vi.fn().mockRejectedValue(new Error('stream expired')),
      rebuild: vi.fn().mockResolvedValue(false),
    });
    postBlockKit.mockRejectedValueOnce(new Error('Slack final delivery failed'));

    await expect(executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true,
      streamFactory: factory, requireSuccessfulDelivery: true,
    })).rejects.toThrow('Final Slack delivery failed');
  });

  it('通常のSocket Modeはagentのエラー結果を従来どおり返す', async () => {
    mockRunSkill.mockResolvedValueOnce(okResult({
      isError: true,
      subtype: 'agent_error',
      result: 'agent failed',
    }));

    await expect(executeAndReply({ prompt: '/foo', channel: 'C1' }))
      .resolves.toMatchObject({ result: { isError: true } });
  });
});


describe('executeAndReply 割り込み（signal abort）', () => {
  it('galスナップショットの中断文を表示する', async () => {
    const botProfile = loadBotProfile({
      profileId: 'gal',
      platform: 'macos',
      repoRoot: join(import.meta.dirname, '..', '..', '..'),
    });
    const ac = new AbortController();
    mockRunSkill.mockImplementationOnce(async () => {
      ac.abort();
      throw new Error('killed by SIGTERM');
    });

    await executeAndReply({ prompt: '/foo', channel: 'C1', signal: ac.signal, botProfile });

    expect(updateMessage).toHaveBeenCalledWith('C1', 'progress-ts', botProfile.profile.progress.interruptedText,
      expect.objectContaining({
        blocks: expect.arrayContaining([
          expect.objectContaining({
            elements: [expect.objectContaining({ text: expect.stringContaining(botProfile.profile.progress.interruptedNote) })],
          }),
        ]),
      }));
  });

  it('signal が abort されたら中断扱い: ✅/⚠️ を付けず saveThread せず、throw しない', async () => {
    const ac = new AbortController();
    // 実行中に abort されて子プロセスが kill された状況を模す（reject）
    mockRunSkill.mockImplementationOnce(async () => {
      ac.abort();
      throw new Error('killed by SIGTERM');
    });
    const ret = await executeAndReply({
      prompt: '/foo', channel: 'C1', triggerTs: 'trig-1', signal: ac.signal,
    });
    expect(ret.aborted).toBe(true);
    expect(mockAddReaction).not.toHaveBeenCalledWith('C1', 'trig-1', 'white_check_mark');
    expect(mockAddReaction).not.toHaveBeenCalledWith('C1', 'trig-1', 'warning');
    expect(mockSaveThread).not.toHaveBeenCalled();
  });

  it('signal を runSkill に渡す', async () => {
    const ac = new AbortController();
    await executeAndReply({ prompt: '/foo', channel: 'C1', signal: ac.signal });
    expect(mockRunSkill.mock.calls[0][0].signal).toBe(ac.signal);
  });
});

describe('executeAndReply isResumeError 拡張（codex）', () => {
  it("subtype==='resume_error' で新規セッション再実行にフォールバックする", async () => {
    mockGetThread.mockReturnValue({ engine: 'codex', sessionId: 'sess-resume' });
    mockRunSkill
      .mockResolvedValueOnce(okResult({ isError: true, subtype: 'resume_error', errorDetail: 'codex resume failed: ...' }))
      .mockResolvedValueOnce(okResult());
    await executeAndReply({
      prompt: '/foo',
      channel: 'C1',
      threadTs: 'T1',
      sessionId: 'sess-resume',
      engine: 'codex',
    });
    // 1回目 resume 失敗 → codex sessionだけclear → 2回目 新規（sessionId 無し）
    expect(mockRunSkill).toHaveBeenCalledTimes(2);
    expect(mockClearEngineSession).toHaveBeenCalledWith('C1', 'T1', 'codex');
    expect(mockRunSkill.mock.calls[1][0].sessionId).toBeUndefined();
  });

  it("errorDetail に 'codex resume failed' を含む場合も再実行する", async () => {
    mockGetThread.mockReturnValue({ engine: 'codex', sessionId: 'sess-resume' });
    mockRunSkill
      .mockResolvedValueOnce(okResult({ isError: true, subtype: 'error', errorDetail: 'codex resume failed: thread not found' }))
      .mockResolvedValueOnce(okResult());
    await executeAndReply({
      prompt: '/foo',
      channel: 'C1',
      threadTs: 'T1',
      sessionId: 'sess-resume',
      engine: 'codex',
    });
    expect(mockRunSkill).toHaveBeenCalledTimes(2);
  });
});

describe('executeAndReply ストリーミング経路', () => {
  it('galの進捗文をストリームの本文後タイトルへ渡す', async () => {
    const { factory } = makeStreamFactory();
    const botProfile = loadBotProfile({
      profileId: 'gal',
      platform: 'macos',
      repoRoot: join(import.meta.dirname, '..', '..', '..'),
    });
    const singleTitleProfile = {
      ...botProfile,
      profile: {
        ...botProfile.profile,
        progress: { ...botProfile.profile.progress, messages: ['💅 ギャルが考え中〜'] },
      },
    };

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true,
      streamFactory: factory, botProfile: singleTitleProfile,
    });

    expect(factory).toHaveBeenCalledWith(expect.objectContaining({
      thinkingTitle: '💅 ギャルが考え中〜',
    }));
  });

  it('streaming:true かつ threadTs ありならストリームを使い、進捗バブルは投稿しない', async () => {
    const { factory, stream } = makeStreamFactory();
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1',
      streaming: true, recipientUserId: 'U9', streamFactory: factory,
    });

    expect(factory).toHaveBeenCalledWith(expect.objectContaining({
      channel: 'C1', threadTs: 'T1', recipientUserId: 'U9',
    }));
    expect(stream.start).toHaveBeenCalledTimes(1);
    expect(postBlockKit).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('streaming:true でも threadTs が無ければ従来方式', async () => {
    const { factory } = makeStreamFactory();
    await executeAndReply({
      prompt: '/foo', channel: 'C1', streaming: true, streamFactory: factory,
    });
    expect(factory).not.toHaveBeenCalled();
    expect(postBlockKit).toHaveBeenCalled();
  });

  it('streaming:false なら threadTs があっても従来方式', async () => {
    const { factory } = makeStreamFactory();
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: false, streamFactory: factory,
    });
    expect(factory).not.toHaveBeenCalled();
    expect(postBlockKit).toHaveBeenCalled();
  });

  it('ストリーム開始に失敗したら従来方式へフォールバックして実行を続ける', async () => {
    const factory = vi.fn().mockRejectedValue(new Error('invalid_thread_ts'));
    const ret = await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });
    expect(postBlockKit).toHaveBeenCalled();
    expect(mockRunSkill).toHaveBeenCalledTimes(1);
    expect(ret.sessionId).toBe('sess-new');
  });

  it('onProgress の内容をストリームへ流し、完了時に stopStream の blocks を渡す', async () => {
    const { factory, stream } = makeStreamFactory();
    mockRunSkill.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ text: '', toolCalls: ['Read(/a)'] });
      onProgress({ text: '完了しました', toolCalls: [] });
      return okResult();
    });

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1',
      streaming: true, recipientUserId: 'U9', streamFactory: factory,
    });

    expect(stream.progress).toHaveBeenNthCalledWith(1, { text: '', toolCalls: ['Read(/a)'] });
    expect(stream.progress).toHaveBeenNthCalledWith(2, { text: '完了しました', toolCalls: [] });
    expect(formatStopStreamBlocks).toHaveBeenCalledWith(expect.objectContaining({ toolCount: 3 }));
    expect(stream.stop).toHaveBeenCalledWith(expect.objectContaining({
      blocks: [{ type: 'divider' }],
    }));
  });

  it('本文が1度も流れなかったときだけ stopStream に最終出力を補う', async () => {
    const { factory, stream } = makeStreamFactory();
    mockRunSkill.mockResolvedValueOnce(okResult({ result: 'ツールだけで終わりました' }));
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });
    expect(stream.stop.mock.calls[0][0].markdownText).toBe('ツールだけで終わりました');
  });

  it('エラー時は本文を補わない（エラー内容は blocks 側が持つので二重表示しない）', async () => {
    const { factory, stream } = makeStreamFactory();
    mockRunSkill.mockResolvedValueOnce(okResult({ isError: true, result: 'こわれたます' }));
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });
    expect(stream.stop.mock.calls[0][0].markdownText).toBeUndefined();
    expect(formatStopStreamBlocks).toHaveBeenCalledWith(expect.objectContaining({ isError: true }));
  });

  it('完了後に chat.update で組み直す（カード・流した本文・指標を渡す）', async () => {
    const { factory, stream } = makeStreamFactory();
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1',
      streaming: true, recipientUserId: 'U9', streamFactory: factory,
    });

    expect(formatRebuildBlocks).toHaveBeenCalledWith(expect.objectContaining({
      card: { type: 'task_card', task_id: 't0' },
      texts: ['中間結果です', '完了しました'],
      toolCount: 3,
      sessionId: 'sess-new',
    }));
    expect(stream.rebuild).toHaveBeenCalledWith(expect.objectContaining({
      blocks: [{ type: 'context' }],
    }));
    // 組み直しは stop のあと（stop 済みメッセージを更新する）
    expect(stream.stop.mock.invocationCallOrder[0]).toBeLessThan(stream.rebuild.mock.invocationCallOrder[0]);
  });

  it('組み直しに失敗してもストリーミングのままの見た目で完走する', async () => {
    const { factory, stream } = makeStreamFactory({
      rebuild: vi.fn().mockRejectedValue(new Error('message_not_found')),
    });
    const ret = await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(stream.stop).toHaveBeenCalled();
    expect(ret.sessionId).toBe('sess-new');
    expect(mockSaveThread).toHaveBeenCalled();
  });

  it('割り込み時はストリームを中断表示で閉じ、saveThread しない', async () => {
    const { factory, stream } = makeStreamFactory();
    const ac = new AbortController();
    mockRunSkill.mockImplementationOnce(async () => {
      ac.abort();
      throw new Error('killed by SIGTERM');
    });

    const ret = await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', triggerTs: 'trig-1',
      streaming: true, streamFactory: factory, signal: ac.signal,
    });

    expect(ret.aborted).toBe(true);
    expect(stream.stop).toHaveBeenCalledWith(
      expect.objectContaining({ markdownText: expect.stringContaining('新しい依頼が来たため') }),
    );
    expect(mockSaveThread).not.toHaveBeenCalled();
  });

  it('resume 失敗のやり直しはgalの保存済み文言を流してから再実行する', async () => {
    const { factory, stream } = makeStreamFactory();
    const botProfile = loadBotProfile({
      profileId: 'gal', platform: 'macos', repoRoot: join(import.meta.dirname, '..', '..', '..'),
    });
    mockGetThread.mockReturnValue({ engine: 'claude', sessionId: 'sess-resume' });
    mockRunSkill
      .mockResolvedValueOnce(okResult({ isError: true, subtype: 'resume_error' }))
      .mockResolvedValueOnce(okResult());

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', sessionId: 'sess-resume',
      streaming: true, streamFactory: factory, botProfile,
    });

    expect(mockRunSkill).toHaveBeenCalledTimes(2);
    expect(stream.progress).toHaveBeenCalledWith(
      expect.objectContaining({ text: botProfile.profile.progress.resumeResetText }),
    );
  });
});

/**
 * ストリームは chat.startStream から約5分で Slack 側に閉じられる（2026-08-06 実測）。
 * 5分を超えた実行では stop が message_not_in_streaming_state で失敗するが、
 * 閉じた後でも chat.update / chat.postMessage は通る。結果とセッションを落とさないこと。
 */
describe('executeAndReply ストリーム失効時（5分超え）', () => {
  const expired = () => new Error('An API error occurred: message_not_in_streaming_state');

  it('stop が失敗しても実行は成功として返し、セッションを保存する', async () => {
    const { factory } = makeStreamFactory({ stop: vi.fn().mockRejectedValue(expired()) });
    const ret = await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(ret.sessionId).toBe('sess-new');
    expect(mockSaveThread).toHaveBeenCalledWith('C1', 'T1', expect.objectContaining({ sessions: { claude: expect.objectContaining({ sessionId: 'sess-new' }) } }));
  });

  it('stop が失敗しても chat.update で同じバブルへ結果を書き戻す', async () => {
    const { factory, stream } = makeStreamFactory({ stop: vi.fn().mockRejectedValue(expired()) });
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(stream.rebuild).toHaveBeenCalledWith(expect.objectContaining({ blocks: [{ type: 'context' }] }));
    // 組み直しが通ったのでスレッドへの追加投稿はしない（二重投稿の防止）
    expect(postBlockKit).not.toHaveBeenCalled();
  });

  it('失効後の発言が textLog に無くても、最終出力を本文の末尾に継ぎ足す', async () => {
    // ストリームは「4回目」で失効し、以降の本文は流れていない状況を作る
    const { factory } = makeStreamFactory({
      stop: vi.fn().mockRejectedValue(expired()),
      textLog: vi.fn().mockReturnValue(['1回目', '4回目']),
    });
    mockRunSkill.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ text: 'ぜんぶおわったます', toolCalls: [] });
      return okResult({ result: 'ぜんぶおわったます' });
    });

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(formatRebuildBlocks).toHaveBeenCalledWith(expect.objectContaining({
      texts: ['1回目', '4回目', 'ぜんぶおわったます'],
    }));
  });

  it('最後まで流し込めていれば本文を重複させない', async () => {
    const { factory } = makeStreamFactory({ textLog: vi.fn().mockReturnValue(['中間結果です', '完了しました']) });
    mockRunSkill.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ text: '完了しました', toolCalls: [] });
      return okResult({ result: '完了しました' });
    });

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(formatRebuildBlocks).toHaveBeenCalledWith(expect.objectContaining({
      texts: ['中間結果です', '完了しました'],
    }));
  });

  it('stop も組み直しも失敗したらスレッドへ投稿して結果を届ける', async () => {
    const { factory } = makeStreamFactory({
      stop: vi.fn().mockRejectedValue(expired()),
      rebuild: vi.fn().mockRejectedValue(expired()),
    });
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(postBlockKit).toHaveBeenCalledWith('C1', [{ type: 'context' }], expect.any(String), { thread_ts: 'T1' });
  });

  it('stop が通っていれば組み直しの失敗でスレッドへ投稿し直さない（二重投稿の防止）', async () => {
    const { factory } = makeStreamFactory({ rebuild: vi.fn().mockRejectedValue(new Error('message_not_found')) });
    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(postBlockKit).not.toHaveBeenCalled();
  });

  it('実行が失敗しストリームも失効していたら、エラーをスレッドへ出す', async () => {
    const { factory } = makeStreamFactory({ stop: vi.fn().mockRejectedValue(expired()) });
    mockRunSkill.mockRejectedValueOnce(new Error('CLI がこわれたます'));

    await expect(executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    })).rejects.toThrow('CLI がこわれたます');

    expect(replyInThread).toHaveBeenCalledWith('C1', 'T1', expect.stringContaining('CLI がこわれたます'));
  });
});

/**
 * ストリーム失効を検知した後の進捗表示。「凍っている間、依頼者に何も見えない」を防ぐため、
 * ストリーミング導入前と同じ chat.update（stream.rebuild）による進捗更新へフォールバックする。
 */
describe('executeAndReply ストリーム失効後のフォールバック進捗（chat.update）', () => {
  it('append 失敗で dropped になった後、続く onProgress で stream.rebuild が呼ばれる', async () => {
    const { factory, stream } = makeStreamFactory({
      progress: vi.fn().mockRejectedValueOnce(new Error('message_not_in_streaming_state')),
    });
    mockRunSkill.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ text: '1回目', toolCalls: [] }); // append 失敗 → dropped
      await flush();
      onProgress({ text: '2回目', toolCalls: [] }); // フォールバック経路
      await flush();
      return okResult();
    });

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    expect(stream.rebuild).toHaveBeenCalledWith(expect.objectContaining({
      blocks: [{ type: 'fallback-context' }],
    }));
    expect(mockLogger.info).toHaveBeenCalledWith('Stream expired; falling back to chat.update progress');
  });

  it('失効後の onProgress では stream.progress（append）はもう呼ばれない', async () => {
    const { factory, stream } = makeStreamFactory({
      progress: vi.fn().mockRejectedValueOnce(new Error('message_not_in_streaming_state')),
    });
    mockRunSkill.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ text: '1回目', toolCalls: [] });
      await flush();
      onProgress({ text: '2回目', toolCalls: [] });
      await flush();
      onProgress({ text: '3回目', toolCalls: [] });
      await flush();
      return okResult();
    });

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });

    // 最初の1回（失敗した1回）だけ。以降はフォールバック（record のみ）に回る
    expect(stream.progress).toHaveBeenCalledTimes(1);
  });

  it('1500ms 未満の連続呼び出しでは rebuild が2回走らない（スロットル）', async () => {
    const { factory, stream } = makeStreamFactory({
      progress: vi.fn().mockRejectedValueOnce(new Error('message_not_in_streaming_state')),
    });
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

    mockRunSkill.mockImplementationOnce(async ({ onProgress }) => {
      onProgress({ text: '1回目', toolCalls: [] }); // append 失敗 → dropped
      await flush();
      onProgress({ text: '2回目', toolCalls: [] }); // フォールバック1回目 → rebuild する
      await flush();
      onProgress({ text: '3回目', toolCalls: [] }); // 同時刻 → スロットルされ rebuild しない
      await flush();
      now += 1500;
      onProgress({ text: '4回目', toolCalls: [] }); // 1500ms 経過 → rebuild する
      await flush();
      return okResult();
    });

    await executeAndReply({
      prompt: '/foo', channel: 'C1', threadTs: 'T1', streaming: true, streamFactory: factory,
    });
    nowSpy.mockRestore();

    const fallbackRebuilds = stream.rebuild.mock.calls.filter(
      ([arg]) => arg.blocks === formatFallbackProgressBlocks.mock.results[0].value,
    );
    // フォールバックによる rebuild は「2回目」と「4回目」の2回だけ（「3回目」はスロットルで抑制）
    expect(fallbackRebuilds).toHaveLength(2);
  });
});
