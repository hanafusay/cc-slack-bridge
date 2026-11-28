vi.mock('../../lib/agent/mac-agent-safety.mjs', () => ({ loadMacAgentSafety: () => null }));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const sharedWorkspaceFixture = fileURLToPath(new URL('../fixtures/shared-workspace', import.meta.url));

// claude 経路は実際に CLI を spawn してしまう。skill-runner は CLAUDE_CLI を
// モジュール読み込み時の const で確定するため、import より前に存在しないパスを指して
// 即座に spawn error → reject させる（本物の claude を起動させない）。
// ここで検証するのは「claude 経路では codex に委譲しないこと」だけ。
process.env.CLAUDE_CLI_PATH = '/nonexistent/claude-cli-for-test';

// codex-runner を丸ごとモックして、dispatcher の分岐だけを検証する。
// （codex 経路は runCodexSkill のモックに委譲、claude 経路は runCodexSkill が呼ばれないことだけ確認）
const runCodexSkill = vi.fn();
vi.mock('../../lib/agent/codex-runner.mjs', () => ({
  runCodexSkill,
}));

// 直列化そのものは workspace-execution.test.mjs が見る。ここでは runSkill が
// runWorkspaceExecution を通すか通さないかの分岐だけを検証する。
const runWorkspaceExecution = vi.fn((workspaceId, runOnce) => runOnce());
vi.mock('../../lib/agent/workspace/workspace-execution.mjs', () => ({
  runWorkspaceExecution,
}));

const pullUpstream = vi.fn(async () => ({}));
const pushAheadCommits = vi.fn(async () => ({}));
vi.mock('../../lib/agent/workspace/git-sync.mjs', () => ({ pullUpstream, pushAheadCommits }));

const { runSkill, describeToolUse, shortenPaths } = await import('../../lib/agent/skill-runner.mjs');

describe('runSkill — engine dispatcher', () => {
  beforeEach(() => {
    runCodexSkill.mockReset();
  });

  it("engine==='codex' なら runCodexSkill に委譲し、戻り値をそのまま返す", async () => {
    const sentinel = { result: 'codex done', sessionId: 'thread-x', isError: false };
    runCodexSkill.mockResolvedValue(sentinel);

    const params = {
      engine: 'codex',
      prompt: '/scan-channels',
      cwd: '/tmp/work',
      permissionMode: 'bypassPermissions',
      codexModel: 'gpt-5.1-codex',
      codexReasoningEffort: 'high',
      sessionId: 'thread-x',
    };

    const out = await runSkill(params);

    expect(out).toBe(sentinel);
    expect(runCodexSkill).toHaveBeenCalledTimes(1);
    // params をそのまま透過していること（codexModel / codexReasoningEffort 含む）
    expect(runCodexSkill).toHaveBeenCalledWith(params);
  });

  it('engine 未指定なら runCodexSkill に委譲しない（claude 経路）', async () => {
    // CLAUDE_CLI は存在しないパスを指しているので spawn error で reject する。
    await expect(
      runSkill({
        prompt: '/noop',
        cwd: '/tmp',
        permissionMode: 'plan',
        timeoutMinutes: 1,
      }),
    ).rejects.toThrow();

    expect(runCodexSkill).not.toHaveBeenCalled();
  });

  it("engine==='claude' を明示しても runCodexSkill に委譲しない", async () => {
    await expect(
      runSkill({
        engine: 'claude',
        prompt: '/noop',
        cwd: '/tmp',
        permissionMode: 'plan',
        timeoutMinutes: 1,
      }),
    ).rejects.toThrow();

    expect(runCodexSkill).not.toHaveBeenCalled();
  });

  it('ClaudeへはSlack本文をstdinだけで渡し、argvと起動ログへは含めない', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'claude-stdin-transport-'));
    const executable = path.join(root, 'fake-claude');
    const argvPath = path.join(root, 'argv.txt');
    const stdinPath = path.join(root, 'stdin.txt');
    const cwdPath = path.join(root, 'cwd.txt');
    const secretPrompt = 'Slack本文: 顧客名を含む依頼なのでargvとログに残してはいけない';
    const previousCliPath = process.env.CLAUDE_CLI_PATH;
    const previousCaptureArgv = process.env.CAPTURE_ARGV;
    const previousCaptureStdin = process.env.CAPTURE_STDIN;
    const previousCaptureCwd = process.env.CAPTURE_CWD;

    writeFileSync(executable, `#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\\n' "$@" > "$CAPTURE_ARGV"
pwd > "$CAPTURE_CWD"
cat > "$CAPTURE_STDIN"
printf '%s\\n' '{"type":"result","subtype":"success","result":"done","session_id":"thread-stdin","num_turns":1,"total_cost_usd":0,"duration_ms":1}'
`);
    chmodSync(executable, 0o700);

    try {
      process.env.CLAUDE_CLI_PATH = executable;
      process.env.CAPTURE_ARGV = argvPath;
      process.env.CAPTURE_STDIN = stdinPath;
      process.env.CAPTURE_CWD = cwdPath;
      vi.resetModules();
      const { runSkill: runFreshSkill } = await import('../../lib/agent/skill-runner.mjs');
      const logLines = [];
      const output = await runFreshSkill({
        prompt: secretPrompt,
        cwd: sharedWorkspaceFixture,
        permissionMode: 'bypassPermissions',
        timeoutMinutes: 1,
        logger: { info: (line) => logLines.push(line) },
      });

      expect(output.isError).toBe(false);
      expect(readFileSync(argvPath, 'utf8')).not.toContain(secretPrompt);
      expect(readFileSync(stdinPath, 'utf8')).toBe(secretPrompt);
      expect(readFileSync(cwdPath, 'utf8').trim()).toBe(sharedWorkspaceFixture);
      expect(logLines.join('\n')).not.toContain(secretPrompt);
    } finally {
      if (previousCliPath === undefined) delete process.env.CLAUDE_CLI_PATH;
      else process.env.CLAUDE_CLI_PATH = previousCliPath;
      if (previousCaptureArgv === undefined) delete process.env.CAPTURE_ARGV;
      else process.env.CAPTURE_ARGV = previousCaptureArgv;
      if (previousCaptureStdin === undefined) delete process.env.CAPTURE_STDIN;
      else process.env.CAPTURE_STDIN = previousCaptureStdin;
      if (previousCaptureCwd === undefined) delete process.env.CAPTURE_CWD;
      else process.env.CAPTURE_CWD = previousCaptureCwd;
      vi.resetModules();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('shortenPaths（表示用のパス短縮）', () => {
  const CWD = '/Users/example-user/Repositories/cc-slack-bridge';

  it('作業ディレクトリ配下は相対パスにする', () => {
    expect(shortenPaths(`${CWD}/lib/bridge/slack/stream-reply.mjs`, CWD)).toBe('lib/bridge/slack/stream-reply.mjs');
  });

  it('コマンド文字列の中の作業ディレクトリも畳む', () => {
    expect(shortenPaths(`find ${CWD} -iname "stream*"`, CWD)).toBe('find . -iname "stream*"');
  });

  it('作業ディレクトリ外のホーム配下は ~/ にする', () => {
    const home = process.env.HOME;
    expect(shortenPaths(`${home}/Repositories/assistant/CLAUDE.md`, CWD)).toBe('~/Repositories/assistant/CLAUDE.md');
  });

  it('cwd 未指定でも壊れない', () => {
    expect(shortenPaths('Slack chat.appendStream', undefined)).toBe('Slack chat.appendStream');
  });
});

describe('describeToolUse（ツール呼び出しの説明）', () => {
  const CWD = '/Users/example-user/Repositories/cc-slack-bridge';

  it('代表的な引数キーから detail を取る', () => {
    expect(describeToolUse({ name: 'Read', input: { file_path: `${CWD}/lib/a.mjs` } }, { cwd: CWD }))
      .toEqual({ name: 'Read', detail: 'lib/a.mjs' });
    expect(describeToolUse({ name: 'WebSearch', input: { query: '押上 天気' } }))
      .toEqual({ name: 'WebSearch', detail: '押上 天気' });
  });

  it('既知のキーが無ければキー名と値を並べる（(...) に潰さない）', () => {
    expect(describeToolUse({ name: 'TaskUpdate', input: { taskId: '5', status: 'in_progress' } }))
      .toEqual({ name: 'TaskUpdate', detail: 'taskId=5 status=in_progress' });
  });

  it('引数が無ければ detail は空', () => {
    expect(describeToolUse({ name: 'Weird', input: {} })).toEqual({ name: 'Weird', detail: '' });
  });

  it('配列の引数は連結する', () => {
    expect(describeToolUse({ name: 'X', input: { files: ['a.mjs', 'b.mjs'] } }))
      .toEqual({ name: 'X', detail: 'a.mjs, b.mjs' });
  });
});

describe('runSkill — serialize（他の実行を待つか）', () => {
  const baseParams = {
    engine: 'codex',
    prompt: '/scan-channels',
    cwd: '/tmp/work',
    permissionMode: 'bypassPermissions',
    workspaceId: 'assistant',
  };

  beforeEach(() => {
    runCodexSkill.mockReset();
    runCodexSkill.mockResolvedValue({ result: 'done', isError: false });
    runWorkspaceExecution.mockClear();
  });

  it('既定では workspace の列に並ぶ（定期実行はこちら）', async () => {
    await runSkill({ ...baseParams });
    expect(runWorkspaceExecution).toHaveBeenCalledTimes(1);
    expect(runWorkspaceExecution.mock.calls[0][0]).toBe('assistant');
  });

  it('serialize:false なら列に並ばず即座に走る（Slackからの対話はこちら）', async () => {
    await runSkill({ ...baseParams, serialize: false });
    expect(runWorkspaceExecution).not.toHaveBeenCalled();
    expect(runCodexSkill).toHaveBeenCalledTimes(1);
  });

  it('workspaceId が無ければ serialize を指定しなくても列に並ばない', async () => {
    await runSkill({ ...baseParams, workspaceId: undefined });
    expect(runWorkspaceExecution).not.toHaveBeenCalled();
  });

  it('列に並ぶ実行だけが、前後で作業フォルダの git を取り込み・送信する', async () => {
    pullUpstream.mockClear();
    pushAheadCommits.mockClear();
    await runSkill({ ...baseParams });
    expect(pullUpstream).toHaveBeenCalledWith('/tmp/work');
    expect(pushAheadCommits).toHaveBeenCalledWith('/tmp/work');
  });

  it('serialize:false の実行は git に触らない（並行中の他の実行の未 commit を巻き込まない）', async () => {
    pullUpstream.mockClear();
    pushAheadCommits.mockClear();
    await runSkill({ ...baseParams, serialize: false });
    expect(pullUpstream).not.toHaveBeenCalled();
    expect(pushAheadCommits).not.toHaveBeenCalled();
  });
});
