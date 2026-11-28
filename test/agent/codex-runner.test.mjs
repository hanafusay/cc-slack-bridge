vi.mock('../../lib/agent/mac-agent-safety.mjs', () => ({ loadMacAgentSafety: () => null }));
import { afterEach, describe, it, expect, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'node:url';
import {
  buildCodexArgs,
  createCodexEventCollector,
  findCodexSessionFile,
  readCodexSessionContext,
} from '../../lib/agent/codex-runner.mjs';

const sharedWorkspaceFixture = fileURLToPath(new URL('../fixtures/shared-workspace', import.meta.url));

describe('buildCodexArgs', () => {
  it('新規実行: exec + 共通フラグ。Slack本文はargvへ載せずstdin指定の - を末尾にする', () => {
    const secretPrompt = 'Slack本文: これはargvやログに出してはいけない';
    const args = buildCodexArgs({
      prompt: secretPrompt,
      permissionMode: 'bypassPermissions',
    });

    expect(args.slice(0, 1)).toEqual(['exec']);
    expect(args).not.toContain('resume');
    expect(args).toContain('--json');
    expect(args).toContain('--skip-git-repo-check');
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain(secretPrompt);
    expect(args[args.length - 1]).toBe('-');
  });

  it('resume: exec resume <sessionId> の順序で始まる', () => {
    const args = buildCodexArgs({
      prompt: 'continue',
      sessionId: 'thread-abc',
    });

    expect(args.slice(0, 3)).toEqual(['exec', 'resume', 'thread-abc']);
    expect(args).toContain('--json');
    expect(args).not.toContain('continue');
    expect(args[args.length - 1]).toBe('-');
  });

  it('bypassPermissions 以外なら yolo フラグを付けない', () => {
    const args = buildCodexArgs({
      prompt: 'p',
      permissionMode: 'plan',
    });

    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('codexModel 指定時のみ -m を付ける', () => {
    const withModel = buildCodexArgs({ prompt: 'p', codexModel: 'gpt-5-codex' });
    expect(withModel).toContain('-m');
    expect(withModel).toContain('gpt-5-codex');

    const without = buildCodexArgs({ prompt: 'p' });
    expect(without).not.toContain('-m');
  });

  it('codexReasoningEffort 指定時のみ -c model_reasoning_effort を付ける', () => {
    const args = buildCodexArgs({ prompt: 'p', codexReasoningEffort: 'high' });
    expect(args).toContain('-c');
    expect(args).toContain('model_reasoning_effort="high"');

    const without = buildCodexArgs({ prompt: 'p' });
    expect(without).not.toContain('-c');
  });

  it('claude 用 model は codex に渡さない（buildCodexArgs に model キーは無い）', () => {
    const args = buildCodexArgs({ prompt: 'p', model: 'fable', codexModel: undefined });
    expect(args).not.toContain('fable');
    expect(args).not.toContain('-m');
  });
});

describe('runCodexSkill prompt transport', () => {
  const previousCodexCliPath = process.env.CODEX_CLI_PATH;
  const previousPlatform = process.env.CC_SLACK_BRIDGE_PLATFORM;
  const previousCaptureArgv = process.env.CAPTURE_ARGV;
  const previousCaptureStdin = process.env.CAPTURE_STDIN;
  const previousCaptureCwd = process.env.CAPTURE_CWD;
  const temporaryDirectories = [];

  afterEach(() => {
    vi.resetModules();
    if (previousCodexCliPath === undefined) delete process.env.CODEX_CLI_PATH;
    else process.env.CODEX_CLI_PATH = previousCodexCliPath;
    if (previousPlatform === undefined) delete process.env.CC_SLACK_BRIDGE_PLATFORM;
    else process.env.CC_SLACK_BRIDGE_PLATFORM = previousPlatform;
    if (previousCaptureArgv === undefined) delete process.env.CAPTURE_ARGV;
    else process.env.CAPTURE_ARGV = previousCaptureArgv;
    if (previousCaptureStdin === undefined) delete process.env.CAPTURE_STDIN;
    else process.env.CAPTURE_STDIN = previousCaptureStdin;
    if (previousCaptureCwd === undefined) delete process.env.CAPTURE_CWD;
    else process.env.CAPTURE_CWD = previousCaptureCwd;
    for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  it('CodexへはSlack本文をstdinだけで渡し、argvと起動ログへは含めない', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-stdin-transport-'));
    temporaryDirectories.push(root);
    const executable = path.join(root, 'fake-codex');
    const argvPath = path.join(root, 'argv.txt');
    const stdinPath = path.join(root, 'stdin.txt');
    const cwdPath = path.join(root, 'cwd.txt');
    const secretPrompt = 'Slack本文: 顧客名を含む依頼なのでargvとログに残してはいけない';

    writeFileSync(executable, `#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\\n' "$@" > "$CAPTURE_ARGV"
pwd > "$CAPTURE_CWD"
cat > "$CAPTURE_STDIN"
printf '%s\\n' '{"type":"thread.started","thread_id":"thread-stdin"}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'
`);
    chmodSync(executable, 0o700);

    process.env.CODEX_CLI_PATH = executable;
    process.env.CC_SLACK_BRIDGE_PLATFORM = 'darwin';
    process.env.CAPTURE_ARGV = argvPath;
    process.env.CAPTURE_STDIN = stdinPath;
    process.env.CAPTURE_CWD = cwdPath;
    vi.resetModules();
    const { runCodexSkill: runFreshCodexSkill } = await import('../../lib/agent/codex-runner.mjs');
    const logLines = [];
    const output = await runFreshCodexSkill({
      prompt: secretPrompt,
      cwd: sharedWorkspaceFixture,
      permissionMode: 'bypassPermissions',
      timeoutMinutes: 1,
      logger: { info: (line) => logLines.push(line), debug: () => {} },
      onProgress: () => {},
    });

    expect(output.isError).toBe(false);
    expect(readFileSync(argvPath, 'utf8')).not.toContain(secretPrompt);
    expect(readFileSync(argvPath, 'utf8').trimEnd().split('\n').at(-1)).toBe('-');
    expect(readFileSync(stdinPath, 'utf8')).toBe(secretPrompt);
    expect(readFileSync(cwdPath, 'utf8').trim()).toBe(sharedWorkspaceFixture);
    expect(logLines.join('\n')).not.toContain(secretPrompt);
    expect(logLines.join('\n')).not.toContain(output.sessionId);
    expect(logLines.join('\n')).not.toContain('sessionId=');
  });
});

describe('createCodexEventCollector', () => {
  // 設計書のイベント例に沿ったサンプル NDJSON（成功シーケンス）
  const successEvents = [
    { type: 'thread.started', thread_id: 'uuid-123' },
    { type: 'item.started', item: { type: 'command_execution', command: 'ls -la /tmp' } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'ls -la /tmp', exit_code: 0, status: 'completed' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '途中経過です' } },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 50, reasoning_output_tokens: 5 } },
    { type: 'item.completed', item: { type: 'agent_message', text: '最終回答です' } },
    { type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 20, output_tokens: 80, reasoning_output_tokens: 8 } },
  ];

  it('成功: 最後の agent_message を result、thread_id を sessionId、usage 合算、numTurns を集計', () => {
    const collector = createCodexEventCollector();
    for (const e of successEvents) collector.accept(e);
    const out = collector.finalize({ exitCode: 0, stderr: '', durationMs: 1234 });

    expect(out.result).toBe('最終回答です');
    expect(out.sessionId).toBe('uuid-123');
    expect(out.cost).toBe(0);
    expect(out.numTurns).toBe(2);
    expect(out.isError).toBe(false);
    expect(out.subtype).toBe('success');
    expect(out.errorDetail).toBeUndefined();
    expect(out.usage).toEqual({
      input_tokens: 300,
      cached_input_tokens: 30,
      output_tokens: 130,
      reasoning_output_tokens: 13,
    });
  });

  it('onProgress: agent_message は text、tool 系は toolCalls 表示文字列に変換', () => {
    const calls = [];
    const collector = createCodexEventCollector({ onProgress: (p) => calls.push(p) });
    collector.accept({ type: 'item.completed', item: { type: 'command_execution', command: 'echo hi' } });
    collector.accept({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'slack', tool: 'send' } });
    collector.accept({ type: 'item.completed', item: { type: 'web_search', query: 'codex cli' } });
    collector.accept({ type: 'item.completed', item: { type: 'agent_message', text: 'hello' } });

    expect(calls[0]).toEqual({ text: '', toolCalls: ['Bash(echo hi)'] });
    expect(calls[1]).toEqual({ text: '', toolCalls: ['slack/send(...)'] });
    expect(calls[2]).toEqual({ text: '', toolCalls: ['WebSearch(codex cli)'] });
    expect(calls[3]).toEqual({ text: 'hello', toolCalls: [] });
  });

  it('turn.failed: isError + subtype error + errorDetail に message', () => {
    const collector = createCodexEventCollector();
    collector.accept({ type: 'thread.started', thread_id: 'uuid-x' });
    collector.accept({ type: 'turn.failed', error: { message: 'model overloaded' } });
    const out = collector.finalize({ exitCode: 1, stderr: 'stderr line', durationMs: 10 });

    expect(out.isError).toBe(true);
    expect(out.subtype).toBe('error');
    expect(out.numTurns).toBe(1);
    expect(out.errorDetail).toContain('model overloaded');
  });

  it('error イベント: isError + message を errorDetail に', () => {
    const collector = createCodexEventCollector();
    collector.accept({ type: 'error', message: 'fatal boom' });
    const out = collector.finalize({ exitCode: 1, stderr: '', durationMs: 10 });

    expect(out.isError).toBe(true);
    expect(out.subtype).toBe('error');
    expect(out.errorDetail).toContain('fatal boom');
  });

  it('agent_message ゼロ件 & exit≠0 はエラー扱い', () => {
    const collector = createCodexEventCollector();
    collector.accept({ type: 'thread.started', thread_id: 'uuid-y' });
    const out = collector.finalize({ exitCode: 2, stderr: 'oops', durationMs: 10 });

    expect(out.isError).toBe(true);
    expect(out.result).toBe('');
    expect(out.errorDetail).toContain('oops');
  });

  it('resume_error: sessionId 指定 && thread.started 未受信 && 失敗', () => {
    const collector = createCodexEventCollector();
    // thread.started を受信しないまま失敗
    collector.accept({ type: 'error', message: 'unknown session' });
    const out = collector.finalize({
      exitCode: 1,
      stderr: 'resume failed',
      durationMs: 10,
      requestedResume: true,
    });

    expect(out.isError).toBe(true);
    expect(out.subtype).toBe('resume_error');
    expect(out.errorDetail.startsWith('codex resume failed: ')).toBe(true);
  });

  it('resume 成功（thread.started 受信）は resume_error にしない', () => {
    const collector = createCodexEventCollector();
    for (const e of successEvents) collector.accept(e);
    const out = collector.finalize({ exitCode: 0, stderr: '', durationMs: 10, requestedResume: true });

    expect(out.subtype).toBe('success');
    expect(out.isError).toBe(false);
  });

  it('Codex 0.139.0 形式: session_meta + event_msg.payload から result/sessionId/usage/turns を集計', () => {
    const collector = createCodexEventCollector();
    collector.accept({ type: 'session_meta', payload: { id: 'uuid-new' } });
    collector.accept({
      type: 'turn_context',
      payload: {
        model: 'codex-auto',
        effort: 'high',
        collaboration_mode: { settings: { model: 'codex-auto', reasoning_effort: 'high' } },
      },
    });
    collector.accept({ type: 'event_msg', payload: { type: 'task_started' } });
    collector.accept({ type: 'event_msg', payload: { type: 'agent_message', message: '途中です', phase: 'commentary' } });
    collector.accept({
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 999, cached_input_tokens: 999, output_tokens: 999, reasoning_output_tokens: 999 },
          last_token_usage: { input_tokens: 10, cached_input_tokens: 2, output_tokens: 3, reasoning_output_tokens: 1 },
        },
        rate_limits: {
          primary: { used_percent: 13.0, window_minutes: 300 },
        },
      },
    });
    collector.accept({ type: 'event_msg', payload: { type: 'agent_message', message: '最終回答です', phase: 'final_answer' } });
    collector.accept({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '最終回答です' } });
    const out = collector.finalize({ exitCode: 0, stderr: '', durationMs: 10 });

    expect(out.result).toBe('最終回答です');
    expect(out.sessionId).toBe('uuid-new');
    expect(out.numTurns).toBe(1);
    expect(out.isError).toBe(false);
    expect(out.model).toBe('codex-auto');
    expect(out.effort).toBe('high');
    expect(out.rateLimits).toEqual({
      primary: { used_percent: 13, window_minutes: 300 },
    });
    expect(out.usage).toEqual({
      input_tokens: 10,
      cached_input_tokens: 2,
      output_tokens: 3,
      reasoning_output_tokens: 1,
    });
  });

  it('resume 時に session_meta が無くても task_started があれば要求 sessionId を維持する', () => {
    const collector = createCodexEventCollector();
    collector.accept({ type: 'event_msg', payload: { type: 'task_started' } });
    collector.accept({ type: 'event_msg', payload: { type: 'agent_message', message: 'resumed', phase: 'final_answer' } });
    collector.accept({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'resumed' } });
    const out = collector.finalize({
      exitCode: 0,
      stderr: '',
      durationMs: 10,
      requestedResume: true,
      requestedSessionId: 'uuid-existing',
    });

    expect(out.subtype).toBe('success');
    expect(out.isError).toBe(false);
    expect(out.sessionId).toBe('uuid-existing');
  });
});

describe('Codex session JSONL context fallback', () => {
  it('sessionId を含む JSONL を探して turn_context から model/effort を読む', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codex-sessions-'));
    const dayDir = path.join(root, '2024', '01', '02');
    mkdirSync(dayDir, { recursive: true });
    const sessionId = '00000000-0000-4000-8000-000000000123';
    const file = path.join(dayDir, `rollout-2024-01-02T03-04-05-${sessionId}.jsonl`);
    writeFileSync(file, [
      JSON.stringify({ type: 'session_meta', payload: { id: sessionId } }),
      JSON.stringify({
        type: 'turn_context',
        payload: {
          model: 'gpt-5.5',
          collaboration_mode: { settings: { model: 'gpt-5.5', reasoning_effort: 'high' } },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 13.0, window_minutes: 300 },
          },
        },
      }),
      '',
    ].join('\n'));

    expect(findCodexSessionFile(sessionId, root)).toBe(file);
    expect(readCodexSessionContext(sessionId, root)).toEqual({
      model: 'gpt-5.5',
      effort: 'high',
      rateLimits: {
        primary: { used_percent: 13, window_minutes: 300 },
      },
    });
  });
});
