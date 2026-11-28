// Run OpenAI Codex CLI (`codex exec`) directly as a subprocess.
// 意図: Anthropic の 2026-06-15 課金変更対策で claude -p の代替実行系として codex exec を使えるようにする。
// runSkill() と同一契約で返し、呼び出し元が engine を渡すだけで切り替わる。
import { spawn } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { homedir } from 'os';
import path from 'path';
import { createInterface } from 'readline';
import { sanitizeAgentChildEnv } from './agent-child-env.mjs';
import { loadMacAgentSafety } from './mac-agent-safety.mjs';
import { MAC_AGENT_INSTRUCTIONS } from './safety-instructions.mjs';

// 意図: codex は PATH 解決に任せる（launchd 環境で PATH に無い場合は .env の CODEX_CLI_PATH で絶対パスを与える。lib/shared/load-env.mjs が listener 起動時に .env を process.env へ流す）。
const CODEX_CLI = process.env.CODEX_CLI_PATH || 'codex';

function defaultCodexSessionsRoot() {
  const codexHome = process.env.CODEX_HOME || path.join(homedir(), '.codex');
  return path.join(codexHome, 'sessions');
}

export function findCodexSessionFile(sessionId, sessionsRoot = defaultCodexSessionsRoot()) {
  if (!sessionId || !sessionsRoot || !existsSync(sessionsRoot)) return null;

  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(sessionId)) {
        return fullPath;
      }
    }
  }
  return null;
}

export function readCodexSessionContext(sessionId, sessionsRoot = defaultCodexSessionsRoot()) {
  const filePath = findCodexSessionFile(sessionId, sessionsRoot);
  if (!filePath) return {};

  let model = '';
  let effort = '';
  let rateLimits = null;
  try {
    const lines = readFileSync(filePath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const payload = event?.payload || {};
      if (event.type === 'turn_context') {
        const settings = payload.collaboration_mode?.settings || {};
        if (!model && (payload.model || settings.model)) model = payload.model || settings.model;
        if (!effort && (payload.effort || payload.reasoning_effort || settings.reasoning_effort)) {
          effort = payload.effort || payload.reasoning_effort || settings.reasoning_effort;
        }
      } else if ((event.type === 'token_count' || (event.type === 'event_msg' && payload.type === 'token_count')) && payload.rate_limits) {
        rateLimits = payload.rate_limits;
      }
      if (model && effort && rateLimits) break;
    }
  } catch {
    return {};
  }

  return { model, effort, rateLimits };
}

/**
 * codex exec の引数配列を組み立てる pure function
 *
 * @param {Object} opts
 * @param {string} opts.prompt - プロンプト（本文はargvに載せず、runCodexSkillがstdinへ渡す）
 * @param {string} [opts.permissionMode] - "bypassPermissions" なら承認/サンドボックスを完全無効化
 * @param {string} [opts.codexModel] - codex 用モデル（指定時のみ -m。claude の model は渡さない）
 * @param {string} [opts.codexReasoningEffort] - model_reasoning_effort（指定時のみ -c）
 * @param {string} [opts.sessionId] - 継続する thread_id（指定時 resume）
 * @returns {string[]}
 */
export function buildCodexArgs({
  prompt,
  permissionMode,
  codexModel,
  codexReasoningEffort,
  sessionId,
  safety = null,
}) {
  // 新規: exec / 継続: exec resume <SESSION_ID>
  const args = ['exec'];
  if (sessionId) {
    args.push('resume', sessionId);
  }
  args.push('--json', '--skip-git-repo-check');

  if (safety) {
    args.push('--ignore-user-config', '--ignore-rules', '--strict-config');
    for (const override of safety.codexConfigOverrides) args.push('-c', override);
    args.push('-c',
      `developer_instructions=${JSON.stringify(MAC_AGENT_INSTRUCTIONS)}`);
  } else if (permissionMode === 'bypassPermissions') {
    // claude の --dangerously-skip-permissions と同義の運用（無人実行）
    args.push('--dangerously-bypass-approvals-and-sandbox');
  }
  if (codexModel) {
    args.push('-m', codexModel);
  }
  if (codexReasoningEffort) {
    args.push('-c', `model_reasoning_effort="${codexReasoningEffort}"`);
  }

  // Slack本文をargvやsudo監査ログへ残さない。Codex CLIは - でstdinを初期指示として読む。
  // promptはここでは使わず、runCodexSkillがchild.stdinへそのまま渡す。
  args.push('-');
  return args;
}

/**
 * codex item イベントを onProgress 形式（{text, toolCalls}）に変換する
 * 意図: 既存 skill-runner.mjs の onProgress 形式（agent_message → text、tool_use → 表示文字列）に合わせる。
 *
 * @param {Object} item - codex イベントの item オブジェクト
 * @returns {{ text: string, toolCall: string|null }}
 */
function deriveProgressFromItem(item) {
  if (!item || typeof item !== 'object') return { text: '', toolCall: null };
  switch (item.type) {
    case 'agent_message':
      return { text: item.text || item.message || item.last_agent_message || '', toolCall: null };
    case 'command_execution': {
      const cmd = (item.command || '').slice(0, 60);
      return { text: '', toolCall: `Bash(${cmd})` };
    }
    case 'exec_command_begin':
    case 'exec_command_end': {
      const cmd = (item.command || item.parsed_cmd || '').toString().slice(0, 60);
      return { text: '', toolCall: `Bash(${cmd})` };
    }
    case 'mcp_tool_call': {
      const server = item.server || '';
      const tool = item.tool || '';
      return { text: '', toolCall: `${server}/${tool}(...)` };
    }
    case 'mcp_tool_call_begin':
    case 'mcp_tool_call_end': {
      const invocation = item.invocation || {};
      const server = invocation.server || item.server || '';
      const tool = invocation.tool || item.tool || '';
      return { text: '', toolCall: `${server}/${tool}(...)` };
    }
    case 'web_search':
    case 'web_search_begin':
    case 'web_search_end':
      return { text: '', toolCall: `WebSearch(${item.query || ''})` };
    default:
      return { text: '', toolCall: null };
  }
}

/**
 * NDJSON イベントを1件ずつ受けて状態を蓄積し、最後に runSkill 互換の戻り値を出す pure なコレクタ。
 * spawn から切り離してテスト可能にするための実装本体。
 *
 * @param {Object} [params]
 * @param {function} [params.onProgress] - 既存 skill-runner と同形式 ({text, toolCalls}) で呼ぶ
 * @returns {{ accept: function(Object): void, finalize: function(Object): Object }}
 */
export function createCodexEventCollector({ onProgress } = {}) {
  let threadStarted = false;
  let sessionId = undefined;
  let lastAgentMessage = '';
  let numTurns = 0;
  let errorMessage = '';
  let model = '';
  let effort = '';
  let rateLimits = null;
  // usage は turn.completed の合算
  const usage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
  };

  function addUsage(u) {
    if (!u || typeof u !== 'object') return;
    usage.input_tokens += u.input_tokens || 0;
    usage.cached_input_tokens += u.cached_input_tokens || 0;
    usage.output_tokens += u.output_tokens || 0;
    usage.reasoning_output_tokens += u.reasoning_output_tokens || 0;
  }

  function recordAgentMessage(text) {
    if (!text) return;
    lastAgentMessage = text;
    if (onProgress) {
      onProgress({ text, toolCalls: [] });
    }
  }

  function recordExecutionContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    const settings = ctx.collaboration_mode?.settings || {};
    const nextModel = ctx.model || settings.model;
    const nextEffort = ctx.effort || ctx.reasoning_effort || settings.reasoning_effort;
    if (nextModel) model = nextModel;
    if (nextEffort) effort = nextEffort;
  }

  function emitProgressFromItem(item) {
    const { text, toolCall } = deriveProgressFromItem(item);
    if (text) {
      recordAgentMessage(text);
    } else if (onProgress && toolCall) {
      onProgress({ text: '', toolCalls: [toolCall] });
    }
  }

  function addTokenCountUsage(info) {
    // Codex の保存 JSONL では token_count.info.last_token_usage が「このターン分」。
    // total_token_usage は累計なので、足し込むと過大計上になる。
    addUsage(info?.last_token_usage || info?.total_token_usage);
  }

  function acceptPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    switch (payload.type) {
      case 'session_meta':
        threadStarted = true;
        sessionId = payload.id || payload.session_id || sessionId;
        recordExecutionContext(payload);
        break;
      case 'thread.started':
        threadStarted = true;
        sessionId = payload.thread_id || payload.session_id || payload.id || sessionId;
        recordExecutionContext(payload);
        break;
      case 'turn_context':
        recordExecutionContext(payload);
        break;
      case 'task_started':
        threadStarted = true;
        recordExecutionContext(payload);
        break;
      case 'item.completed': {
        emitProgressFromItem(payload.item || {});
        break;
      }
      case 'item.started':
      case 'item.updated': {
        // 進捗のみ通知（最終応答には使わない）
        const { toolCall } = deriveProgressFromItem(payload.item || {});
        if (onProgress && toolCall) onProgress({ text: '', toolCalls: [toolCall] });
        break;
      }
      case 'agent_message':
        recordAgentMessage(payload.text || payload.message || payload.last_agent_message || '');
        break;
      case 'exec_command_begin':
      case 'exec_command_end':
      case 'mcp_tool_call_begin':
      case 'mcp_tool_call_end':
      case 'web_search_begin':
      case 'web_search_end':
        emitProgressFromItem(payload);
        break;
      case 'turn.completed':
        numTurns += 1;
        addUsage(payload.usage);
        break;
      case 'task_complete':
        numTurns += 1;
        recordAgentMessage(payload.last_agent_message || '');
        break;
      case 'turn.failed':
      case 'task_failed':
      case 'turn_aborted':
        numTurns += 1;
        if (payload.error?.message) errorMessage = payload.error.message;
        else if (payload.message) errorMessage = payload.message;
        break;
      case 'token_count':
        addTokenCountUsage(payload.info);
        if (payload.rate_limits) rateLimits = payload.rate_limits;
        break;
      case 'error':
      case 'stream_error':
        if (payload.message) errorMessage = payload.message;
        else if (payload.error?.message) errorMessage = payload.error.message;
        break;
      default:
        break;
    }
  }

  // NDJSON イベントを1件受ける
  function accept(event) {
    if (!event || typeof event !== 'object') return;
    // codex exec --json / 永続セッション JSONL はバージョンにより形が違う。
    // 旧想定: { type: 'thread.started' } / { type: 'item.completed', item: ... }
    // Codex 0.139.0 系: { type: 'session_meta', payload: ... } /
    //                 { type: 'event_msg', payload: { type: 'agent_message', ... } }
    if (event.type === 'session_meta') {
      acceptPayload({ type: 'session_meta', ...(event.payload || {}) });
      return;
    }
    if (event.type === 'turn_context') {
      acceptPayload({ type: 'turn_context', ...(event.payload || {}) });
      return;
    }
    if (event.type === 'event_msg') {
      acceptPayload(event.payload || {});
      return;
    }
    acceptPayload(event);
  }

  /**
   * 蓄積した状態から runSkill 互換の戻り値を組み立てる。
   *
   * @param {Object} ctx
   * @param {number} ctx.exitCode - プロセスの exit code
   * @param {string} [ctx.stderr] - stderr 末尾（エラー詳細補足用）
   * @param {number} ctx.durationMs
   * @param {boolean} [ctx.requestedResume] - sessionId 指定で実行したか（resume_error 判定用）
   * @param {string} [ctx.requestedSessionId] - resume 時に要求した thread_id
   * @param {boolean} [ctx.timedOut]
   * @param {number} [ctx.timeoutMinutes]
   * @returns {Object} runSkill 互換 + usage
   */
  function finalize({ exitCode, stderr = '', durationMs, requestedResume = false, requestedSessionId, timedOut = false, timeoutMinutes }) {
    const stderrTail = stderr.trim().split('\n').slice(-3).join(' ');
    // codex は USD を返さないため cost は 0（ログフォーマット互換のため数値を維持）
    const hasError = Boolean(errorMessage);
    // agent_message ゼロ件 & exit≠0 もエラー
    const noResultFailure = !lastAgentMessage && exitCode !== 0;
    // resume 指定したのに thread.started を一度も受信しなかった = resume 失敗。
    // 意図: codex の exit code 体系は未文書化で、無効/期限切れ session への resume が
    // exit 0 + 無出力で返る可能性がある（設計 point 8: 防御的実装）。そのため exit code に
    // 依らず「resume 要求したのに thread が始まらなかった」だけで失敗とみなす。
    const resumeFailed = requestedResume && !threadStarted;
    let isError = hasError || noResultFailure || resumeFailed;

    let subtype = isError ? 'error' : 'success';
    let errorDetail;
    if (isError) {
      const parts = [];
      if (errorMessage) parts.push(errorMessage);
      if (timedOut) parts.push(`Timeout after ${timeoutMinutes} minutes`);
      else if (stderrTail) parts.push(stderrTail);
      else if (!errorMessage) parts.push(`Exited with code ${exitCode}`);
      errorDetail = parts.join(' ').trim();

      // resume 失敗判定: sessionId 指定 && thread.started 未受信
      if (resumeFailed) {
        subtype = 'resume_error';
        errorDetail = `codex resume failed: ${errorDetail}`.trim();
      }
    }

    return {
      result: lastAgentMessage || '',
      cost: 0,
      durationMs,
      sessionId: sessionId || requestedSessionId,
      numTurns,
      isError,
      subtype,
      errorDetail,
      usage,
      model,
      effort,
      rateLimits,
    };
  }

  return { accept, finalize };
}

/**
 * codex exec をサブプロセスとして起動し、runSkill 互換の戻り値を返す。
 *
 * @param {Object} params
 * @param {string} params.prompt - スキルプロンプト（例: "/scan-channels"）
 * @param {string} params.cwd - 作業ディレクトリ
 * @param {string} params.permissionMode - "bypassPermissions" | その他
 * @param {string} [params.codexModel] - codex 用モデル
 * @param {string} [params.codexReasoningEffort] - model_reasoning_effort
 * @param {number} [params.timeoutMinutes=30] - タイムアウト（分）
 * @param {string} [params.sessionId] - resume する thread_id
 * @param {import('../shared/logger.mjs').Logger} [params.logger]
 * @param {function} [params.onProgress] - 進捗コールバック
 * @param {number} [params.maxTurns] - 非対応（注記のみ）
 * @param {boolean} [params.disableAutoMemory] - 非対応（注記のみ）
 * @param {string[]} [params.disallowedTools] - 非対応（注記のみ）
 * @returns {Promise<{ result: string, cost: number, durationMs: number, sessionId: string, numTurns: number, isError: boolean, subtype: string, errorDetail?: string, usage: Object, model?: string, effort?: string }>}
 */
export async function runCodexSkill({
  prompt,
  cwd,
  permissionMode,
  codexModel,
  codexReasoningEffort,
  timeoutMinutes = 30,
  sessionId,
  signal,
  logger,
  onProgress,
  maxTurns,
  disableAutoMemory,
  disallowedTools,
}) {
  const startTime = Date.now();

  // codex に対応の無いオプションは無視する（1行注記）
  const unsupported = [];
  if (maxTurns !== undefined && maxTurns !== null) unsupported.push('maxTurns');
  if (disableAutoMemory) unsupported.push('disableAutoMemory');
  if (disallowedTools && disallowedTools.length > 0) unsupported.push('disallowedTools');
  if (unsupported.length > 0) {
    logger?.debug(`codex exec does not support these options, ignoring: ${unsupported.join(', ')}`);
  }

  const safety = loadMacAgentSafety({ cwd });
  const requestedResume = Boolean(sessionId);
  const args = buildCodexArgs({
    prompt,
    permissionMode,
    codexModel,
    codexReasoningEffort,
    sessionId,
    safety,
  });

  logger?.info(`Starting codex skill: mode=${permissionMode}, model=${codexModel || 'default'}${requestedResume ? ', resume' : ''}`);

  return new Promise((resolve, reject) => {
    const env = sanitizeAgentChildEnv(process.env, { restricted: true });
    // Prevent nested session detection — clear all Claude Code env vars
    for (const key of Object.keys(env)) {
      if (key.startsWith('CLAUDE')) delete env[key];
    }
    // 意図: auth.json があると OPENAI_API_KEY 等が効くと ChatGPT 認証に固定できない報告あり → 除去。
    // HOME は auth.json 解決に必須なのでそのまま残す。
    delete env.OPENAI_API_KEY;
    delete env.CODEX_API_KEY;

    const collector = createCodexEventCollector({ onProgress });
    const spawnSpec = { command: CODEX_CLI, args, options: { cwd } };

    const child = spawn(spawnSpec.command, spawnSpec.args, {
      ...spawnSpec.options,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Codex CLIの - はstdinから初期指示を読む。本文をargvへ出さない。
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

    let stderrBuf = '';

    // Parse NDJSON from stdout
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      try {
        collector.accept(JSON.parse(line));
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

      const output = collector.finalize({
        exitCode: code,
        stderr: stderrBuf,
        durationMs,
        requestedResume,
        requestedSessionId: sessionId,
        timedOut,
        timeoutMinutes,
      });
      if ((!output.model || !output.effort) && output.sessionId) {
        const sessionContext = readCodexSessionContext(output.sessionId);
        if (!output.model && sessionContext.model) output.model = sessionContext.model;
        if (!output.effort && sessionContext.effort) output.effort = sessionContext.effort;
        if (!output.rateLimits && sessionContext.rateLimits) output.rateLimits = sessionContext.rateLimits;
      }
      if (!output.model && codexModel) output.model = codexModel;
      if (!output.effort && codexReasoningEffort) output.effort = codexReasoningEffort;

      // result イベント無し相当（agent_message ゼロ件）かつ非0 exit でも、
      // 既存 runSkill と異なり codex はイベントから状態を再構築できるため resolve する
      // （isError フラグで呼び出し元が判定）。完全に何も得られず非0 のときだけ reject。
      // ただし subtype==='resume_error' は必ず resolve する: resume 失敗の典型形
      // （thread.started 無し → sessionId 無し・result 空・numTurns 0・非0 exit）は
      // gotAnything=false になるが、ここで reject すると呼び出し元の resume フォールバック
      // （新規会話で再実行）が走らず Slack に生エラーが出てしまう（設計 point 8）。
      const gotAnything = output.sessionId || output.result || output.numTurns > 0;
      if (output.subtype !== 'resume_error' && !gotAnything && code !== 0) {
        const detail = timedOut
          ? `Timeout after ${timeoutMinutes} minutes`
          : stderrBuf.trim().split('\n').slice(-3).join(' ') || `Exited with code ${code}`;
        reject(new Error(detail));
        return;
      }

      logger?.info(`Codex skill completed: subtype=${output.subtype}, turns=${output.numTurns}, cost=$${output.cost.toFixed(4)}, duration=${(output.durationMs / 1000).toFixed(1)}s, engine=codex, model=${output.model || 'default'}, effort=${output.effort || 'default'}, rateLimits=${JSON.stringify(output.rateLimits || null)}, usage=${JSON.stringify(output.usage)}`);
      resolve(output);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      reject(new Error(`Failed to spawn codex CLI: ${err.message}`));
    });
  });
}
