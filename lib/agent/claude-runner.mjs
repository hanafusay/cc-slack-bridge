/**
 * claude-runner.mjs — Claude Code CLI subprocess adapter.
 * CLI argument construction, stream-json parsing, timeout/abort lifecycle, and Mac credential sandboxing
 * for the Claude engine live here; engine selection and workspace serialization stay in skill-runner.mjs.
 */

import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { sanitizeAgentChildEnv } from './agent-child-env.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { homedir } from 'node:os';
import { loadMacAgentSafety } from './mac-agent-safety.mjs';
import { MAC_AGENT_INSTRUCTIONS } from './safety-instructions.mjs';
import { prepareMacCredentials } from './mac-agent-credentials.mjs';
import { describeToolUse } from './tool-format.mjs';

// Find the Claude Code CLI
const CLAUDE_CLI = process.env.CLAUDE_CLI_PATH || path.join(homedir(), '.local/bin/claude');
export async function runClaudeSkill({
  prompt,
  cwd,
  serialize = true,
  permissionMode,
  claudeModel,
  timeoutMinutes = 30,
  maxTurns = 80,
  disableAutoMemory = false,
  disallowedTools = [],
  sessionId,
  signal,
  logger,
  onProgress,
}) {
  const startTime = Date.now();

  const args = [
    '--print',
    '--output-format', 'stream-json',
    '--max-turns', String(maxTurns),
    '--verbose',
  ];

  const safety = loadMacAgentSafety({ cwd });
  const maskedCredentials = safety ? await prepareMacCredentials(safety) : {};
  if (safety) {
    const settingsObject = JSON.parse(readFileSync(safety.claudeSettingsPath, 'utf8'));
    if (disableAutoMemory) settingsObject.autoMemoryEnabled = false;
    if (Object.keys(maskedCredentials).length) {
      settingsObject.sandbox.network.tlsTerminate = {};
      settingsObject.sandbox.credentials = {
        ...settingsObject.sandbox.credentials,
        envVars: Object.entries(safety.credentialHosts).map(([name, injectHosts]) => ({ name, mode: 'mask', injectHosts })),
      };
    }
    if (safety.claudeMcpServers) args.push('--mcp-config', JSON.stringify({ mcpServers: safety.claudeMcpServers }));
    const settings = JSON.stringify(settingsObject);
    args.push('--system-prompt-snapshot', 'off', '--restricted', '--permission-mode', 'dontAsk', '--settings', settings,
      '--add-dir', safety.repositoriesRoot,
      // 制限モードでも一時ファイルと Skill の手順書を読めるようにする。
      // 書き込みと読み取りの範囲はサンドボックス設定が別に制限する。
      ...['/tmp', '/private/tmp', path.join(homedir(), '.claude/skills'), path.join(homedir(), '.claude/plugins')]
        .flatMap(directory => ['--add-dir', directory]),
      '--tools', 'Bash,Read,Write,Edit,Glob,Grep,Skill,WebSearch,WebFetch,EnterWorktree,ExitWorktree',
      '--append-system-prompt', MAC_AGENT_INSTRUCTIONS);
  } else if (permissionMode === 'bypassPermissions') {
    args.push('--dangerously-skip-permissions');
  }
  if (claudeModel) {
    args.push('--model', claudeModel);
  }
  if (disableAutoMemory && !safety) {
    args.push('--settings', '{"autoMemoryEnabled": false}');
  }
  if (disallowedTools.length > 0) {
    for (const tool of disallowedTools) {
      args.push('--disallowed-tools', tool);
    }
  }
  if (sessionId) {
    args.push('--resume', sessionId);
  }

  logger?.info(`Starting skill: mode=${permissionMode}, model=${claudeModel || 'default'}`);

  return new Promise((resolve, reject) => {
    const env = { ...sanitizeAgentChildEnv(process.env, { restricted: true }), ...maskedCredentials };
    if (Object.keys(maskedCredentials).length) env.CC_SLACK_BRIDGE_MASKED_AUTH = '1';
    // Prevent nested session detection — clear all Claude Code env vars
    for (const key of Object.keys(env)) {
      if (key.startsWith('CLAUDE')) delete env[key];
    }
    // 並行して走る対話実行は共有の作業ツリーへ直接書かず、EnterWorktree で作業用コピーへ移す。
    // worktree を分けると git の index も分かれ、同時 commit による index.lock 競合を避けられる。
    if (serialize === false) env.CC_SLACK_BRIDGE_REQUIRE_WORKTREE = '1';
    const spawnSpec = { command: CLAUDE_CLI, args, options: { cwd } };

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      ...spawnSpec.options,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Claude CLIはstdinを初期指示として読む。本文をargvへ出さない。
    child.stdin.end(prompt);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      logger?.warn(`Timeout after ${timeoutMinutes} minutes, killing process`);
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000);
    }, timeoutMinutes * 60_000);

    // 割り込み（スレッドに新メッセージが来た等）で SIGTERM。意図: 同一スレッドの並行 resume を避ける。
    const onAbort = () => {
      logger?.warn('Aborted, killing process');
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    let resultMsg = null;
    let lastAssistantText = '';
    let stderrBuf = '';

    // Parse NDJSON from stdout
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);

        if (msg.type === 'assistant') {
          const content = msg.message?.content || [];
          const textBlocks = content.filter(b => b.type === 'text').map(b => b.text);
          if (textBlocks.length > 0) {
            lastAssistantText = textBlocks.join('\n');
          }
          if (onProgress) {
            const tools = content.filter(b => b.type === 'tool_use').map(b => describeToolUse(b, { cwd }));
            const toolCalls = tools.map(t => `${t.name}(${t.detail})`);
            onProgress({ text: textBlocks.join('\n'), toolCalls, tools });
          }
        }

        if (msg.type === 'result') {
          resultMsg = msg;
        }
      } catch {
        // Ignore non-JSON lines (e.g. verbose debug output)
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString();
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const durationMs = Date.now() - startTime;

      if (resultMsg) {
        const isError = resultMsg.is_error || resultMsg.subtype !== 'success';
        const output = {
          result: (resultMsg.subtype === 'success' && resultMsg.result) ? resultMsg.result : lastAssistantText,
          cost: resultMsg.total_cost_usd,
          durationMs: resultMsg.duration_ms || durationMs,
          sessionId: resultMsg.session_id,
          numTurns: resultMsg.num_turns,
          isError,
          subtype: resultMsg.subtype,
          // Include stderr for error diagnosis (e.g., session resume failures)
          errorDetail: isError ? stderrBuf.trim() : undefined,
        };
        logger?.info(`Skill completed: subtype=${output.subtype}, turns=${output.numTurns}, cost=$${output.cost?.toFixed(4)}, duration=${(output.durationMs / 1000).toFixed(1)}s`);
        resolve(output);
      } else if (code !== 0) {
        const detail = timedOut
          ? `Timeout after ${timeoutMinutes} minutes`
          : stderrBuf.trim().split('\n').slice(-3).join(' ') || `Exited with code ${code}`;
        reject(new Error(detail));
      } else {
        reject(new Error('No result message received from CLI'));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`Failed to spawn CLI: ${err.message}`));
    });
  });
}
