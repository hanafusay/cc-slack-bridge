import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeWorkspaceConfig,
  resolveWorkspaceForChannel,
  resolveWorkspaceForSkill,
  WorkspaceConfigError,
  WorkspaceRouteRejectedError,
} from '../../lib/config/workspace-config.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');

const legacyConfig = {
  defaults: {
    botProfile: 'assistant',
    cwd: '/Users/example/Repositories/assistant',
    engine: 'claude',
  },
  slack: {
    authorizedUser: 'UOWNER',
    channel: 'CDEFAULT',
  },
  skills: {},
};

const routedConfig = {
  runtime: { bot: 'gal' },
  bots: {
    gal: {
      profile: 'gal',
      allowedUsers: ['UOWNER'],
      channelPolicy: 'configured-only',
      defaultWorkspace: null,
      unmappedChannelPolicy: 'reject',
      channelOverrides: {
        C_SHARED_A: 'workspace-a',
        C_SHARED_B: 'workspace-a',
        C_PERSONAL: 'workspace-main',
      },
    },
  },
  workspaces: {
    'workspace-a': { cwd: '/Users/example/workspaces/workspace-a' },
    'workspace-main': { cwd: '/Users/example/workspaces/workspace-main' },
  },
  defaults: { engine: 'codex' },
  slack: { authorizedUser: 'UOWNER', channel: 'C_SHARED_A' },
  skills: {},
};

describe('normalizeWorkspaceConfig', () => {
  it('keeps the checked-in Mac example on Assistant and one shared assistant workspace', () => {
    const example = JSON.parse(readFileSync(join(repoRoot, 'schedule-config.example.json'), 'utf8'));
    const normalized = normalizeWorkspaceConfig(example);

    expect(normalized.legacy).toBe(false);
    expect(normalized.runtimeBot).toBe('assistant');
    expect(normalized.bot).toMatchObject({
      profile: 'assistant',
      channelPolicy: 'all-visible',
      defaultWorkspace: 'assistant',
      unmappedChannelPolicy: 'use-default',
    });
    expect(normalized.workspaces.assistant.cwd).toBe('/path/to/workspace');
  });

  it('maps a legacy config to the existing Assistant workspace contract', () => {
    expect(normalizeWorkspaceConfig(legacyConfig)).toEqual({
      runtimeBot: 'legacy',
      bot: {
        id: 'legacy',
        profile: 'assistant',
        allowedUsers: null,
        channelPolicy: 'all-visible',
        defaultWorkspace: 'legacy-default',
        unmappedChannelPolicy: 'use-default',
        channelOverrides: {},
      },
      workspaces: {
        'legacy-default': {
          cwd: '/Users/example/Repositories/assistant',
          respondPolicy: 'listed',
        },
      },
      enginePolicy: {
        engine: 'claude',
        claudeModel: undefined,
        listenerClaudeModel: undefined,
        codexModel: undefined,
        codexReasoningEffort: undefined,
        streaming: false,
        timeoutMinutes: undefined,
        maxTurns: undefined,
      },
      legacy: true,
    });
  });

  it('normalizes the selected runtime bot without coupling it to the platform', () => {
    const normalized = normalizeWorkspaceConfig(routedConfig);

    expect(normalized.runtimeBot).toBe('gal');
    expect(normalized.bot.profile).toBe('gal');
    expect(normalized.bot.channelPolicy).toBe('configured-only');
    expect(normalized.enginePolicy).toMatchObject({ engine: 'codex', streaming: false });
    expect(normalized.workspaces['workspace-a'].cwd).toBe('/Users/example/workspaces/workspace-a');
    expect(normalized.legacy).toBe(false);
  });

  it.each([
    ['missing runtime bot', { ...routedConfig, runtime: {} }, 'runtime.bot'],
    ['unknown runtime bot', { ...routedConfig, runtime: { bot: 'missing' } }, 'bots.missing'],
    ['missing bot profile', {
      ...routedConfig,
      bots: { gal: { ...routedConfig.bots.gal, profile: '' } },
    }, 'profile'],
    ['unknown execution engine', {
      ...routedConfig,
      defaults: { ...routedConfig.defaults, engine: 'other' },
    }, 'defaults.engine'],
    ['unsafe workspace ID', {
      ...routedConfig,
      workspaces: { '../escape': { cwd: '/Users/example/escape' } },
    }, 'workspace ID'],
    ['relative workspace path', {
      ...routedConfig,
      workspaces: { ...routedConfig.workspaces, relative: { cwd: 'relative/path' } },
    }, 'absolute path'],
    ['unknown override workspace', {
      ...routedConfig,
      bots: {
        gal: {
          ...routedConfig.bots.gal,
          channelOverrides: { C_SHARED_A: 'missing' },
        },
      },
    }, 'missing'],
    ['unknown default workspace', {
      ...routedConfig,
      bots: {
        gal: {
          ...routedConfig.bots.gal,
          defaultWorkspace: 'missing',
        },
      },
    }, 'missing'],
  ])('rejects %s', (_name, config, expectedMessage) => {
    expect(() => normalizeWorkspaceConfig(config))
      .toThrow(expect.objectContaining({ name: WorkspaceConfigError.name }));
    expect(() => normalizeWorkspaceConfig(config)).toThrow(expectedMessage);
  });
});

describe('resolveWorkspaceForChannel', () => {
  const normalizedConfig = () => normalizeWorkspaceConfig(routedConfig);

  it('uses a channel override before any default', () => {
    expect(resolveWorkspaceForChannel({ normalizedConfig: normalizedConfig(), channelId: 'C_PERSONAL' }))
      .toEqual({
        workspaceId: 'workspace-main',
        cwd: '/Users/example/workspaces/workspace-main',
        respondPolicy: 'listed',
        source: 'override',
      });
  });

  it('allows multiple channels to share one workspace', () => {
    const first = resolveWorkspaceForChannel({ normalizedConfig: normalizedConfig(), channelId: 'C_SHARED_A' });
    const second = resolveWorkspaceForChannel({ normalizedConfig: normalizedConfig(), channelId: 'C_SHARED_B' });

    expect(first.workspaceId).toBe('workspace-a');
    expect(second.workspaceId).toBe('workspace-a');
  });

  it('keeps a thread on its pinned workspace after routes change', () => {
    expect(resolveWorkspaceForChannel({
      normalizedConfig: normalizedConfig(),
      channelId: 'C_PERSONAL',
      pinnedWorkspaceId: 'workspace-a',
    })).toEqual({
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
      respondPolicy: 'listed',
      source: 'thread',
    });
  });

  // 応答ポリシー（要求11・ADR-017）: anyone/listed の2値。未指定は listed に倒し、
  // Mac版等の既存設定の応答範囲を変えない。
  it('carries an explicit anyone respond policy through channel resolution', () => {
    const anyoneConfig = normalizeWorkspaceConfig({
      ...routedConfig,
      workspaces: {
        'workspace-a': { cwd: '/Users/example/workspaces/workspace-a', respondPolicy: 'anyone' },
        'workspace-main': { cwd: '/Users/example/workspaces/workspace-main', respondPolicy: 'listed' },
      },
    });

    expect(resolveWorkspaceForChannel({ normalizedConfig: anyoneConfig, channelId: 'C_SHARED_A' }).respondPolicy)
      .toBe('anyone');
    expect(resolveWorkspaceForChannel({ normalizedConfig: anyoneConfig, channelId: 'C_PERSONAL' }).respondPolicy)
      .toBe('listed');
  });

  it('rejects a workspace with an unknown respond policy', () => {
    expect(() => normalizeWorkspaceConfig({
      ...routedConfig,
      workspaces: {
        'workspace-a': { cwd: '/Users/example/workspaces/workspace-a', respondPolicy: 'everyone' },
        'workspace-main': { cwd: '/Users/example/workspaces/workspace-main' },
      },
    })).toThrowError(WorkspaceConfigError);
  });

  it('rejects an unmapped channel under configured-only policy', () => {
    expect(() => resolveWorkspaceForChannel({
      normalizedConfig: normalizedConfig(),
      channelId: 'C_UNMAPPED',
    })).toThrow(expect.objectContaining({
      name: WorkspaceRouteRejectedError.name,
      code: 'channel_not_configured',
    }));
  });

  it('does not let configured-only fall through to a default workspace', () => {
    const config = normalizeWorkspaceConfig({
      ...routedConfig,
      bots: {
        gal: {
          ...routedConfig.bots.gal,
          defaultWorkspace: 'workspace-main',
          unmappedChannelPolicy: 'use-default',
        },
      },
    });

    expect(() => resolveWorkspaceForChannel({
      normalizedConfig: config,
      channelId: 'C_UNMAPPED',
    })).toThrow(expect.objectContaining({ code: 'channel_not_configured' }));
  });

  it('uses the legacy default for every visible Mac channel', () => {
    const legacy = normalizeWorkspaceConfig(legacyConfig);

    expect(resolveWorkspaceForChannel({ normalizedConfig: legacy, channelId: 'C_ANY_VISIBLE' }))
      .toEqual({
        workspaceId: 'legacy-default',
        cwd: '/Users/example/Repositories/assistant',
        respondPolicy: 'listed',
        source: 'default',
      });
  });
});

describe('resolveWorkspaceForSkill', () => {
  it('uses an explicit skill workspace before the bot default', () => {
    const normalized = normalizeWorkspaceConfig({
      ...routedConfig,
      bots: {
        gal: {
          ...routedConfig.bots.gal,
          defaultWorkspace: 'workspace-main',
        },
      },
    });

    expect(resolveWorkspaceForSkill({
      normalizedConfig: normalized,
      workspaceId: 'workspace-a',
    })).toEqual({
      workspaceId: 'workspace-a',
      cwd: '/Users/example/workspaces/workspace-a',
      respondPolicy: 'listed',
      source: 'skill',
    });
  });

  it('uses the runtime bot default when a skill has no workspace', () => {
    const normalized = normalizeWorkspaceConfig({
      ...routedConfig,
      bots: {
        gal: {
          ...routedConfig.bots.gal,
          defaultWorkspace: 'workspace-main',
        },
      },
    });

    expect(resolveWorkspaceForSkill({ normalizedConfig: normalized })).toEqual({
      workspaceId: 'workspace-main',
      cwd: '/Users/example/workspaces/workspace-main',
      respondPolicy: 'listed',
      source: 'default',
    });
  });

  it('uses defaults.cwd through the legacy default workspace', () => {
    expect(resolveWorkspaceForSkill({
      normalizedConfig: normalizeWorkspaceConfig(legacyConfig),
    })).toEqual({
      workspaceId: 'legacy-default',
      cwd: '/Users/example/Repositories/assistant',
      respondPolicy: 'listed',
      source: 'default',
    });
  });

  it('rejects an unknown explicit workspace before execution', () => {
    expect(() => resolveWorkspaceForSkill({
      normalizedConfig: normalizeWorkspaceConfig(routedConfig),
      workspaceId: 'missing',
    })).toThrow(expect.objectContaining({
      name: WorkspaceRouteRejectedError.name,
      code: 'workspace_not_configured',
    }));
  });
});
