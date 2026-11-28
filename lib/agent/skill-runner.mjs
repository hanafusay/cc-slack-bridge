// Select and serialize agent CLI execution.
// Claude-specific subprocess details live in claude-runner.mjs; Codex stays in codex-runner.mjs.
import { runWorkspaceExecution } from './workspace/workspace-execution.mjs';
import { runClaudeSkill } from './claude-runner.mjs';
export { describeToolUse, shortenPaths } from './tool-format.mjs';

async function syncGit(stepName, cwd, logger) {
  if (!cwd) return;
  try {
    const gitSync = await import('./workspace/git-sync.mjs');
    const result = await gitSync[stepName](cwd);
    if (result.pushed) logger?.info('Pushed agent commits', { cwd, ...result });
  } catch (error) {
    logger?.error('Git sync by parent failed', { cwd, step: stepName, error: error.message });
  }
}

/**
 * Run a Claude Code skill via CLI subprocess
 *
 * @param {Object} params
 * @param {string} params.prompt - Skill prompt (e.g., "/scan-channels")
 * @param {string} params.cwd - Working directory (assistant repo)
 * @param {string} params.permissionMode - "bypassPermissions" | "plan"
 * @param {string} [params.claudeModel] - Claude model to use
 * @param {string} [params.engine] - 実行エンジン: 'claude'（既定）| 'codex'
 * @param {string} [params.codexModel] - codex 用モデル（claude 経路では無視される）
 * @param {string} [params.codexReasoningEffort] - codex の model_reasoning_effort（claude 経路では無視される）
 * @param {number} [params.timeoutMinutes=30] - Timeout in minutes
 * @param {number} [params.maxTurns=50] - Max agentic turns
 * @param {boolean} [params.disableAutoMemory] - Disable auto-memory loading
 * @param {string[]} [params.disallowedTools] - Tools to block
 * @param {string} [params.sessionId] - Resume existing session
 * @param {string} [params.workspaceId] - 直列実行対象のworkspace ID
 * @param {import('../shared/logger.mjs').Logger} [params.logger]
 * @param {function} [params.onProgress] - Progress callback
 * @returns {Promise<{ result: string, cost: number, durationMs: number, sessionId: string, numTurns: number, isError: boolean }>}
 */
export async function runSkill(params) {
  // 取り込み（pull --rebase --autostash）と送信は、列に並ぶ実行だけが行う。並行で走る対話が行うと、
  // 同じ作業フォルダで動く他の実行や利用者の未 commit の編集を退避・復元に巻き込む。
  // 対話が残した commit は、次の直列実行の送信で remote へ送られる。
  const syncsGit = Boolean(params.workspaceId) && params.serialize !== false;
  const execute = async () => {
    if (syncsGit) await syncGit('pullUpstream', params.cwd, params.logger);
    try {
      // engine==='codex' のときだけ codex-runner に委譲する。codex 経路は無依存に保つため dynamic import。
      if (params.engine === 'codex') {
        const { runCodexSkill } = await import('./codex-runner.mjs');
        return await runCodexSkill(params);
      }
      return await runClaudeSkill(params);
    } finally {
      if (syncsGit) await syncGit('pushAheadCommits', params.cwd, params.logger);
    }
  };
  // serialize:false は同じworkspaceの他の実行を待たない。Slackからの対話がこれを使う。
  // 意図: 直列化は「同じファイルの同時編集を避ける」ために入れたが、Claude Code の Edit は
  // 他プロセスの変更を検出して拒否し、エージェントは読み直して整合を取る。守られないのは
  // git の index で、生のgitを同時起動すると index.lock で失敗し得る。ただしエージェント経由では
  // commit の瞬間が重なりにくい。書き込みを伴う直列実行は残しつつ、応答性を優先して対話だけ並行にする。
  if (!params.workspaceId || params.serialize === false) return execute();
  return runWorkspaceExecution(params.workspaceId, execute, {
    signal: params.signal,
    logger: params.logger,
    executionKey: params.executionKey,
    onWaiting: params.onWaiting,
  });
}
