import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const state = vi.hoisted(() => ({ policy: null, capture: null, failure: null, credentials: {} }));
vi.mock('../../lib/agent/mac-agent-credentials.mjs', () => ({ prepareMacCredentials: async () => state.credentials }));
vi.mock('../../lib/agent/mac-agent-safety.mjs', () => ({ loadMacAgentSafety: () => {
  if (state.failure) throw state.failure;
  return state.policy;
} }));
vi.mock('child_process', () => ({ spawn: (command, args, options) => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  let stdin = '';
  child.stdin.on('data', chunk => { stdin += chunk; });
  state.capture = { command, args, env: options.env, get stdin() { return stdin; } };
  setImmediate(() => {
    child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'done', session_id: 'fixture', num_turns: 1 }) + '\n');
    child.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'fixture' }) + '\n');
    child.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }) + '\n');
    child.emit('close', 0);
  });
  return child;
} }));
import { runSkill } from '../../lib/agent/skill-runner.mjs';
import { MAC_AGENT_INSTRUCTIONS } from '../../lib/agent/safety-instructions.mjs';
import { screenMessage } from '../../lib/agent/message-screener.mjs';

let root;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'mac-safety-runner-'));
  const settings = path.join(root, 'settings.json');
  writeFileSync(settings, JSON.stringify({ sandbox: { enabled: true }, permissions: { defaultMode: 'dontAsk' } }));
  state.policy = { claudeSettingsPath: settings, codexProfile: 'assistant-test', repositoriesRoot: root, codexConfigOverrides: ['default_permissions="safe"', 'approval_policy="never"', 'permissions={"safe"={"filesystem"={":root"="deny", ":minimal"="read"}}}'] };
  state.failure = null;
  state.credentials = {};
  state.capture = null;
  vi.stubEnv('CC_SLACK_BRIDGE_PLATFORM', 'macos');
  vi.stubEnv('SLACK_BOT_TOKEN', 'fake-bot-token');
  vi.stubEnv('OTHER_SECRET', 'fake-secret');
  vi.stubEnv('GOG_KEYRING_PASSWORD', 'fake-password');
  vi.stubEnv('BW_SESSION', 'fake-session');
  vi.stubEnv('SSH_AUTH_SOCK', '/fake/socket');
  vi.stubEnv('ORDINARY_VALUE', 'keep');
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

const prompt = 'UNTRUSTED_SLACK_BODY';
function checkTransport() {
  expect(state.capture.stdin).toBe(prompt);
  expect(state.capture.args.join('\n')).not.toContain(prompt);
  expect(state.capture.env.ORDINARY_VALUE).toBe('keep');
  for (const key of ['SLACK_BOT_TOKEN', 'OTHER_SECRET', 'GOG_KEYRING_PASSWORD', 'BW_SESSION', 'SSH_AUTH_SOCK']) {
    expect(state.capture.env).not.toHaveProperty(key);
  }
}
describe('Mac runner process boundaries', () => {
  it.each([undefined, 'fixture-session'])('Claude enforces safety for session %s', async sessionId => {
    await runSkill({ prompt, cwd: root, sessionId, permissionMode: 'bypassPermissions', disableAutoMemory: true });
    checkTransport();
    const args = state.capture.args;
    expect(args).not.toContain('--dangerously-skip-permissions');
    for (const flag of ['--restricted', '--add-dir']) expect(args).toContain(flag);
    expect(args).not.toContain('--strict-mcp-config');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(args[args.indexOf('--system-prompt-snapshot') + 1]).toBe('off');
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe(MAC_AGENT_INSTRUCTIONS);
    expect(args[args.indexOf('--tools') + 1]).toBe('Bash,Read,Write,Edit,Glob,Grep,Skill,WebSearch,WebFetch,EnterWorktree,ExitWorktree');
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({ sandbox: { enabled: true }, permissions: { defaultMode: 'dontAsk' }, autoMemoryEnabled: false });
    if (sessionId) expect(args).toContain('--resume');
  });
  it('Claude configures masking before injecting scoped credentials', async () => {
    writeFileSync(state.policy.claudeSettingsPath, JSON.stringify({ sandbox: { enabled: true, network: {} } }));
    state.policy.credentialHosts = { NOTION_API_KEY: ['api.notion.com'] };
    state.credentials = { NOTION_API_KEY: 'synthetic-notion' };
    await runSkill({ prompt, cwd: root });
    const args = state.capture.args;
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings.sandbox.credentials.envVars).toEqual([{ name: 'NOTION_API_KEY', mode: 'mask', injectHosts: ['api.notion.com'] }]);
    expect(settings.sandbox.network.tlsTerminate).toEqual({});
    expect(state.capture.env.NOTION_API_KEY).toBe('synthetic-notion');
    expect(state.capture.env.CC_SLACK_BRIDGE_MASKED_AUTH).toBe('1');
    expect(args.join(' ')).not.toContain('synthetic-notion');
  });
  it.each([undefined, 'fixture-session'])('Codex enforces safety for session %s', async sessionId => {
    await runSkill({ engine: 'codex', prompt, cwd: root, sessionId, permissionMode: 'bypassPermissions' });
    checkTransport();
    const args = state.capture.args;
    expect(args[0]).toBe('exec');
    expect(args).not.toContain('--profile');
    for (const override of state.policy.codexConfigOverrides) expect(args).toContain(override);
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('--ignore-rules');
    expect(args).toContain('--strict-config');
    expect(args).toContain(`developer_instructions=${JSON.stringify(MAC_AGENT_INSTRUCTIONS)}`);
    if (sessionId) expect(args.slice(1, 3)).toEqual(['resume', sessionId]);
  });
  it.each(['claude', 'codex'])('%s does not spawn when safety config is unavailable', async engine => {
    state.failure = new Error('safety unavailable');
    await expect(runSkill({ engine, prompt, cwd: root })).rejects.toThrow('safety unavailable');
    expect(state.capture).toBeNull();
  });
  it('screener cannot invoke tools or bypass permissions', async () => {
    await screenMessage(prompt);
    const args = state.capture.args;
    expect(args[args.indexOf('--model') + 1]).toBe('haiku');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toContain('--restricted');
    expect(args).toContain('--strict-mcp-config');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args.join('\n')).not.toContain(prompt);
    expect(state.capture.stdin).toContain(prompt);
    expect(state.capture.env).not.toHaveProperty('OTHER_SECRET');
  });

});
