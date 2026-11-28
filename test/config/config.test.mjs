import { afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

describe('runtime config path', () => {
  let directory;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it('reads and refreshes defaults from the explicit runtime config path', async () => {
    directory = mkdtempSync(join(tmpdir(), 'cc-slack-bridge-config-'));
    const configPath = join(directory, 'config.json');
    const writeConfig = (engine) => writeFileSync(configPath, JSON.stringify({
      defaults: { engine },
      skills: {},
      slack: { authorizedUser: 'UTEST', channel: 'CTEST' },
    }));
    writeConfig('codex');
    vi.stubEnv('CC_SLACK_BRIDGE_CONFIG_PATH', configPath);
    vi.resetModules();

    const { defaults: runtimeDefaults, slack: runtimeSlack } = await import('../../lib/config/config.mjs');
    expect(runtimeSlack.authorizedUser).toBe('UTEST');
    expect(runtimeDefaults.engine).toBe('codex');

    writeConfig('claude');
    expect(runtimeDefaults.engine).toBe('claude');
  });

  it('returns one normalized workspace routing snapshot per call', async () => {
    directory = mkdtempSync(join(tmpdir(), 'cc-slack-bridge-workspace-config-'));
    const configPath = join(directory, 'config.json');
    const writeConfig = (cwd) => writeFileSync(configPath, JSON.stringify({
      defaults: { cwd, botProfile: 'assistant' },
      skills: {},
      slack: { authorizedUser: 'UTEST', channel: 'CTEST' },
    }));
    writeConfig('/tmp/assistant-one');
    vi.stubEnv('CC_SLACK_BRIDGE_CONFIG_PATH', configPath);
    vi.resetModules();

    const { getWorkspaceRuntimeConfig } = await import('../../lib/config/config.mjs');
    const first = getWorkspaceRuntimeConfig();
    writeConfig('/tmp/assistant-two');
    const second = getWorkspaceRuntimeConfig();

    expect(first.workspaces['legacy-default'].cwd).toBe('/tmp/assistant-one');
    expect(second.workspaces['legacy-default'].cwd).toBe('/tmp/assistant-two');
    expect(first).not.toBe(second);
  });
});

describe('ADMIN_CHANNEL', () => {
  let directory;

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    if (directory) rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  });

  const loadWith = async (slackConfig) => {
    directory = mkdtempSync(join(tmpdir(), 'cc-slack-bridge-admin-channel-'));
    const configPath = join(directory, 'config.json');
    writeFileSync(configPath, JSON.stringify({ defaults: {}, skills: {}, slack: slackConfig }));
    vi.stubEnv('CC_SLACK_BRIDGE_CONFIG_PATH', configPath);
    vi.resetModules();
    return import('../../lib/config/config.mjs');
  };

  it('adminChannel が設定されていればそれを使う', async () => {
    const { ADMIN_CHANNEL } = await loadWith({ authorizedUser: 'UTEST', channel: 'CTEST', adminChannel: 'CADMIN' });
    expect(ADMIN_CHANNEL).toBe('CADMIN');
  });

  it('adminChannel 未設定なら channel へフォールバックする', async () => {
    const { ADMIN_CHANNEL } = await loadWith({ authorizedUser: 'UTEST', channel: 'CTEST' });
    expect(ADMIN_CHANNEL).toBe('CTEST');
  });
});
