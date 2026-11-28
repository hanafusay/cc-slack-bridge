import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const state = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async importOriginal => ({ ...await importOriginal(), homedir: () => state.home }));
import { loadMacAgentSafety, resolvePython3Command } from '../../lib/agent/mac-agent-safety.mjs';

const validSettings = {
  allowedMcpServers: [{ serverUrl: 'https://mcp.example.test/anthropic' }],
  permissions: { defaultMode: 'dontAsk', blockReadsOutsideWorkingDirectories: true, allow: ['Bash'], deny: ['Read(//private/**)'] },
  sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true,
    filesystem: { allowRead: ['/workspace'], denyRead: ['/private'], allowWrite: ['/workspace'], denyWrite: ['/private'] },
    network: { allowedDomains: ['*'], strictAllowlist: true } },
};
const validProfile = 'allow_login_shell = false\ndefault_permissions = "safe"\napproval_policy = "never"\n[permissions.safe.filesystem]\n":root" = "deny"\n":minimal" = "read"\n';
function hasCodexConfigAncestor(directory) {
  for (let ancestor = directory; ; ancestor = path.dirname(ancestor)) {
    if (existsSync(path.join(ancestor, '.codex/config.toml'))) return true;
    if (ancestor === path.dirname(ancestor)) return false;
  }
}
const isolatedTemporaryRoot = (() => {
  for (const candidate of ['/tmp', tmpdir()]) {
    try {
      const resolved = realpathSync(candidate);
      if (!hasCodexConfigAncestor(resolved)) return resolved;
    } catch {}
  }
  throw new Error('No temporary directory without a .codex/config.toml ancestor is available');
})();
const examplesRoot = fileURLToPath(new URL('../../examples/mac-agent-safety/', import.meta.url));
let policy, policyPath, profilePath, cwd;
function savePolicy(value = policy) { writeFileSync(policyPath, JSON.stringify(value)); }
function load() { return loadMacAgentSafety({ platform: 'macos', policyPath, cwd }); }
beforeEach(() => {
  state.home = mkdtempSync(path.join(isolatedTemporaryRoot, 'mac-safety-loader-'));
  mkdirSync(path.join(state.home, '.codex'));
  const repositoriesRoot = path.join(state.home, 'Repositories');
  cwd = path.join(repositoriesRoot, 'assistant');
  mkdirSync(cwd, { recursive: true });
  policy = { claudeSettingsPath: path.join(state.home, 'settings.json'), codexProfile: 'assistant-test', repositoriesRoot };
  policyPath = path.join(state.home, 'policy.json');
  profilePath = path.join(state.home, '.codex', 'assistant-test.config.toml');
  writeFileSync(policy.claudeSettingsPath, JSON.stringify(validSettings));
  writeFileSync(profilePath, validProfile);
  savePolicy();
});
afterEach(() => rmSync(state.home, { recursive: true, force: true }));
describe('Mac safety configuration boundary', () => {
  it('requires a readable policy on Mac', () => {
    expect(() => loadMacAgentSafety({ platform: 'macos', policyPath: '/missing' })).toThrow('ENOENT');
  });

  it('loads the policy path from CC_SLACK_BRIDGE_MAC_SAFETY_POLICY_PATH when policyPath is not explicit', () => {
    const alternatePolicyPath = path.join(state.home, 'isolated-policy.json');
    writeFileSync(alternatePolicyPath, JSON.stringify(policy));
    const previous = process.env.CC_SLACK_BRIDGE_MAC_SAFETY_POLICY_PATH;
    process.env.CC_SLACK_BRIDGE_MAC_SAFETY_POLICY_PATH = alternatePolicyPath;
    try {
      expect(loadMacAgentSafety({ platform: 'macos', cwd })).toMatchObject(policy);
    } finally {
      if (previous === undefined) delete process.env.CC_SLACK_BRIDGE_MAC_SAFETY_POLICY_PATH;
      else process.env.CC_SLACK_BRIDGE_MAC_SAFETY_POLICY_PATH = previous;
    }
  });

  it('accepts validated CLI settings and a repository cwd', () => {
    expect(load()).toMatchObject(policy);
  });
  it('loads the minimal examples after temporary paths are applied', () => {
    const applyTemporaryPaths = template => template
      .replaceAll('__CLAUDE_SETTINGS_PATH__', policy.claudeSettingsPath)
      .replaceAll('__REPOSITORIES_ROOT__', policy.repositoriesRoot);
    const examplePolicy = JSON.parse(applyTemporaryPaths(readFileSync(path.join(examplesRoot, 'mac-agent-safety.example.json'), 'utf8')));

    writeFileSync(policyPath, JSON.stringify(examplePolicy));
    writeFileSync(policy.claudeSettingsPath, applyTemporaryPaths(readFileSync(path.join(examplesRoot, 'claude-settings.example.json'), 'utf8')));
    writeFileSync(path.join(state.home, '.codex', 'example.config.toml'), readFileSync(path.join(examplesRoot, 'codex-profile.example.toml'), 'utf8'));

    expect(load()).toMatchObject({
      claudeSettingsPath: policy.claudeSettingsPath,
      codexProfile: 'example',
      repositoriesRoot: policy.repositoriesRoot,
    });
  });

  it('returns every validated policy field as native CLI overrides', () => {
    writeFileSync(profilePath, validProfile + '[features]\nnetwork_proxy=true\n[permissions.safe.network]\nenabled=true\n[permissions.safe.network.domains]\n"*"="allow"\n');
    expect(load().codexConfigOverrides).toEqual([
      'allow_login_shell=false',
      'default_permissions="safe"',
      'approval_policy="never"',
      'features={"network_proxy"=true}',
      'permissions={"safe"={"filesystem"={":root"="deny", ":minimal"="read"}, "network"={"enabled"=true, "domains"={"*"="allow"}}}}',
    ]);
  });
  it.each(['claudeSettingsPath', 'codexProfile', 'repositoriesRoot'])('rejects missing %s', key => {
    savePolicy({ ...policy, [key]: '' });
    expect(load).toThrow(key);
  });
  it('rejects traversal in the profile name', () => {
    savePolicy({ ...policy, codexProfile: '../other' });
    expect(load).toThrow('invalid');
  });
  it('stops when a CLI configuration is unreadable', () => {
    rmSync(profilePath);
    expect(load).toThrow('ENOENT');
  });
  it.each([
    { sandbox: { ...validSettings.sandbox, enabled: false } },
    { sandbox: { ...validSettings.sandbox, failIfUnavailable: false } },
    { sandbox: { ...validSettings.sandbox, allowUnsandboxedCommands: true } },
    { sandbox: { ...validSettings.sandbox, filesystem: { ...validSettings.sandbox.filesystem, disabled: true } } },
    { sandbox: { ...validSettings.sandbox, excludedCommands: ['bash'] } },
    { sandbox: { ...validSettings.sandbox, filesystem: { ...validSettings.sandbox.filesystem, disabled: 'false' } } },
    { sandbox: { ...validSettings.sandbox, filesystem: { ...validSettings.sandbox.filesystem, denyRead: [] } } },
    { permissions: { ...validSettings.permissions, defaultMode: 'bypassPermissions' } },
    { sandbox: { ...validSettings.sandbox, filesystem: { ...validSettings.sandbox.filesystem, denyRead: null } } },
    { permissions: { ...validSettings.permissions, deny: 'not-an-array' } },
  ])('rejects unsafe Claude configuration %j', override => {
    writeFileSync(policy.claudeSettingsPath, JSON.stringify({ ...validSettings, ...override }));
    expect(load).toThrow('Mac agent safety');
  });
  it.each([
    undefined, [], [{ serverName: 'untrusted' }], [{ serverCommand: ['sh'] }],
    [{ serverUrl: 'http://mcp.example.test' }], [{ serverUrl: 'https://*.example.test' }],
    [{ serverUrl: 'https://user:password@mcp.example.test' }],
    [{ serverUrl: 'https://mcp.example.test?token=fake' }],
    [{ serverUrl: 'https://mcp.example.test', serverName: 'other' }],
  ])('rejects unsafe MCP allowlist %j', allowedMcpServers => {
    writeFileSync(policy.claudeSettingsPath, JSON.stringify({ ...validSettings, allowedMcpServers }));
    expect(load).toThrow('Mac agent safety');
  });
  it('permits only a configured local MCP when its implementation cannot be rewritten', () => {
    const root = path.join(policy.repositoriesRoot, 'sample-mcp');
    mkdirSync(path.join(root, 'dist'), { recursive: true });
    writeFileSync(path.join(root, 'dist/mcp.js'), '');
    savePolicy({
      ...policy,
      localMcpServers: [{ name: 'sample-mcp', root: 'sample-mcp', entrypoint: 'dist/mcp.js' }],
    });
    const command = ['/usr/bin/env', '-i', `HOME=${state.home}`,
      'PATH=/opt/homebrew/bin:/usr/bin:/bin', 'LC_ALL=C.UTF-8',
      '/opt/homebrew/opt/node@24/bin/node', path.join(root, 'dist/mcp.js')];
    const settings = structuredClone(validSettings);
    settings.allowedMcpServers.push({ serverCommand: command });
    writeFileSync(policy.claudeSettingsPath, JSON.stringify(settings));
    expect(load).toThrow('protected from agent writes');
    settings.sandbox.filesystem.denyWrite.push(root);
    settings.permissions.deny.push(`Edit(/${root}/**)`, `Write(/${root}/**)`);
    writeFileSync(policy.claudeSettingsPath, JSON.stringify(settings));
    expect(load).toThrow('Codex must also protect');
    writeFileSync(profilePath, validProfile + `\n${JSON.stringify(root)} = \"read\"\n`);
    expect(load().claudeMcpServers).toEqual({ 'sample-mcp': {
      command: '/usr/bin/env', args: command.slice(1),
    } });
    writeFileSync(profilePath, validProfile + `\n${JSON.stringify(root)} = \"read\"\n${JSON.stringify(path.join(root, 'dist'))} = \"write\"\n`);
    expect(load).toThrow('Codex must also protect');
    writeFileSync(profilePath, validProfile + `\n${JSON.stringify(root)} = \"read\"\n`);
    settings.allowedMcpServers[1].serverCommand[1] = '-u';
    writeFileSync(policy.claudeSettingsPath, JSON.stringify(settings));
    expect(load).toThrow('configured clean-environment');
  });
  it.each([
    `sandbox_mode = "danger-full-access"\n${validProfile}`,
    validProfile.replace('"deny"', '"read"'),
    validProfile.replace('default_permissions = "safe"', 'default_permissions = "missing"'),
    validProfile.replace('approval_policy = "never"', 'approval_policy = "on-request"'),
    validProfile.replace('allow_login_shell = false', 'allow_login_shell = true'),
    validProfile.replace('allow_login_shell = false\n', ''),
    'this is not TOML',
  ])('rejects unsafe or malformed Codex profile %s', contents => {
    writeFileSync(profilePath, contents);
    expect(load).toThrow('Mac agent safety');
  });
  it('rejects cwd outside the repositories directory', () => {
    cwd = state.home;
    expect(load).toThrow('cwd');
  });
  it('accepts cwd beneath an explicitly audited additional root', () => {
    const additional = path.join(state.home, 'workspace-extra');
    cwd = path.join(additional, 'data');
    mkdirSync(cwd, { recursive: true });
    savePolicy({ ...policy, additionalWorkingDirectories: [additional] });
    expect(load()).toMatchObject({ additionalWorkingDirectories: [additional] });
  });
  it.each([null, 'not-an-array', [null], [''], ['relative/path']])('rejects invalid additional directory list %j', directories => {
    savePolicy({ ...policy, additionalWorkingDirectories: directories });
    expect(load).toThrow('additionalWorkingDirectories');
  });
  it('rejects a missing additional root', () => {
    savePolicy({ ...policy, additionalWorkingDirectories: [path.join(state.home, 'missing')] });
    expect(load).toThrow('ENOENT');
  });
  it('rejects a file as an additional root', () => {
    savePolicy({ ...policy, additionalWorkingDirectories: [policyPath] });
    expect(load).toThrow('must be directories');
  });
  it('rejects a sibling of an audited additional root', () => {
    const additional = path.join(state.home, 'workspace-extra');
    mkdirSync(additional);
    cwd = path.join(state.home, 'workspace-extra-other');
    mkdirSync(cwd);
    savePolicy({ ...policy, additionalWorkingDirectories: [additional] });
    expect(load).toThrow('cwd');
  });
  it('rejects cwd escaping an additional root through a symbolic link', () => {
    const additional = path.join(state.home, 'workspace-extra');
    const outside = path.join(state.home, 'outside');
    mkdirSync(additional);
    mkdirSync(outside);
    cwd = path.join(additional, 'linked');
    symlinkSync(outside, cwd);
    savePolicy({ ...policy, additionalWorkingDirectories: [additional] });
    expect(load).toThrow('cwd');
  });
  it('continues to reject project Codex config beneath an additional root', () => {
    cwd = path.join(state.home, 'workspace-extra');
    mkdirSync(path.join(cwd, '.codex'), { recursive: true });
    writeFileSync(path.join(cwd, '.codex/config.toml'), 'sandbox_mode="danger-full-access"');
    savePolicy({ ...policy, additionalWorkingDirectories: [cwd] });
    expect(load).toThrow('project .codex/config.toml');
  });
  it.each(['cwd', 'repositoriesRoot'])('rejects project Codex configuration at %s', where => {
    const directory = where === 'cwd' ? cwd : policy.repositoriesRoot;
    mkdirSync(path.join(directory, '.codex'));
    writeFileSync(path.join(directory, '.codex/config.toml'), 'sandbox_mode="danger-full-access"');
    expect(load).toThrow('project .codex/config.toml');
  });
  it('ignores the base user config that the CLI is instructed not to load', () => {
    writeFileSync(path.join(state.home, '.codex/config.toml'), 'sandbox_mode="danger-full-access"');
    expect(load()).toMatchObject(policy);
  });
});
