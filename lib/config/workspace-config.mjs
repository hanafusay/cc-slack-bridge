import { isAbsolute } from 'node:path';

const WORKSPACE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const CHANNEL_POLICIES = new Set(['all-visible', 'configured-only']);
const UNMAPPED_POLICIES = new Set(['use-default', 'reject']);
const ENGINES = new Set(['claude', 'codex']);
// 応答ポリシー（要求11・ADR-017）: anyone はそのworkspaceのチャンネルに投稿できる人なら
// 誰でも直接応答、listed は許可リスト＋botのallowedUsersで判定する従来動作。
// 未指定は listed に倒す（Mac版assistant等の既存設定の挙動を変えないための既定値）。
const RESPOND_POLICIES = new Set(['anyone', 'listed']);

export class WorkspaceConfigError extends Error {
  constructor(message, code = 'invalid_workspace_config') {
    super(message);
    this.name = 'WorkspaceConfigError';
    this.code = code;
  }
}

export class WorkspaceRouteRejectedError extends Error {
  constructor(message, code = 'workspace_route_rejected') {
    super(message);
    this.name = 'WorkspaceRouteRejectedError';
    this.code = code;
  }
}

function requireWorkspace(workspaces, workspaceId, settingName) {
  if (!workspaceId || !workspaces[workspaceId]) {
    throw new WorkspaceConfigError(`${settingName} references unknown workspace "${workspaceId}"`);
  }
}

function normalizeWorkspaces(workspaces) {
  if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)) {
    throw new WorkspaceConfigError('workspaces must be an object');
  }

  const normalized = {};
  for (const [workspaceId, workspace] of Object.entries(workspaces)) {
    if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
      throw new WorkspaceConfigError(`workspace ID is invalid: "${workspaceId}"`);
    }
    if (!workspace || typeof workspace.cwd !== 'string' || !isAbsolute(workspace.cwd)) {
      throw new WorkspaceConfigError(`workspaces.${workspaceId}.cwd must be an absolute path`);
    }
    if (workspace.respondPolicy !== undefined && !RESPOND_POLICIES.has(workspace.respondPolicy)) {
      throw new WorkspaceConfigError(`workspaces.${workspaceId}.respondPolicy must be "anyone" or "listed"`);
    }
    normalized[workspaceId] = { cwd: workspace.cwd, respondPolicy: workspace.respondPolicy ?? 'listed' };
  }
  return normalized;
}

function normalizeEnginePolicy(defaults = {}) {
  const engine = defaults.engine || 'claude';
  if (!ENGINES.has(engine)) {
    throw new WorkspaceConfigError('defaults.engine must be "claude" or "codex"');
  }
  return {
    engine,
    claudeModel: defaults.claudeModel,
    listenerClaudeModel: defaults.listenerClaudeModel,
    codexModel: defaults.codexModel,
    codexReasoningEffort: defaults.codexReasoningEffort,
    streaming: defaults.streaming === true,
    timeoutMinutes: defaults.timeoutMinutes,
    maxTurns: defaults.maxTurns,
  };
}

export function normalizeWorkspaceConfig(config) {
  if (!config?.runtime && !config?.bots && !config?.workspaces) {
    const cwd = config?.defaults?.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
      throw new WorkspaceConfigError('defaults.cwd must be an absolute path in legacy config');
    }
    return {
      runtimeBot: 'legacy',
      bot: {
        id: 'legacy',
        profile: config.defaults?.botProfile || 'assistant',
        allowedUsers: null,
        channelPolicy: 'all-visible',
        defaultWorkspace: 'legacy-default',
        unmappedChannelPolicy: 'use-default',
        channelOverrides: {},
      },
      workspaces: { 'legacy-default': { cwd, respondPolicy: 'listed' } },
      enginePolicy: normalizeEnginePolicy(config.defaults),
      legacy: true,
    };
  }

  const runtimeBot = config?.runtime?.bot;
  if (typeof runtimeBot !== 'string' || !runtimeBot) {
    throw new WorkspaceConfigError('runtime.bot is required');
  }
  const rawBot = config?.bots?.[runtimeBot];
  if (!rawBot) {
    throw new WorkspaceConfigError(`bots.${runtimeBot} is required`);
  }
  if (typeof rawBot.profile !== 'string' || !rawBot.profile) {
    throw new WorkspaceConfigError(`bots.${runtimeBot}.profile is required`);
  }
  const workspaces = normalizeWorkspaces(config.workspaces);
  const channelPolicy = rawBot.channelPolicy;
  if (!CHANNEL_POLICIES.has(channelPolicy)) {
    throw new WorkspaceConfigError(`bots.${runtimeBot}.channelPolicy is invalid`);
  }
  const unmappedChannelPolicy = rawBot.unmappedChannelPolicy;
  if (!UNMAPPED_POLICIES.has(unmappedChannelPolicy)) {
    throw new WorkspaceConfigError(`bots.${runtimeBot}.unmappedChannelPolicy is invalid`);
  }
  if (!Array.isArray(rawBot.allowedUsers) || rawBot.allowedUsers.some((id) => typeof id !== 'string' || !id)) {
    throw new WorkspaceConfigError(`bots.${runtimeBot}.allowedUsers must be an array of IDs`);
  }

  const channelOverrides = rawBot.channelOverrides || {};
  if (typeof channelOverrides !== 'object' || Array.isArray(channelOverrides)) {
    throw new WorkspaceConfigError(`bots.${runtimeBot}.channelOverrides must be an object`);
  }
  for (const [channelId, workspaceId] of Object.entries(channelOverrides)) {
    requireWorkspace(workspaces, workspaceId, `bots.${runtimeBot}.channelOverrides.${channelId}`);
  }
  if (rawBot.defaultWorkspace !== null && rawBot.defaultWorkspace !== undefined) {
    requireWorkspace(workspaces, rawBot.defaultWorkspace, `bots.${runtimeBot}.defaultWorkspace`);
  }
  if (unmappedChannelPolicy === 'use-default') {
    requireWorkspace(workspaces, rawBot.defaultWorkspace, `bots.${runtimeBot}.defaultWorkspace`);
  }

  return {
    runtimeBot,
    bot: {
      id: runtimeBot,
      profile: rawBot.profile,
      allowedUsers: [...rawBot.allowedUsers],
      channelPolicy,
      defaultWorkspace: rawBot.defaultWorkspace ?? null,
      unmappedChannelPolicy,
      channelOverrides: { ...channelOverrides },
    },
    workspaces,
    enginePolicy: normalizeEnginePolicy(config.defaults),
    legacy: false,
  };
}

export function resolveWorkspaceForChannel({ normalizedConfig, channelId, pinnedWorkspaceId }) {
  const { bot, workspaces } = normalizedConfig;
  let workspaceId;
  let source;

  if (pinnedWorkspaceId) {
    workspaceId = pinnedWorkspaceId;
    source = 'thread';
  } else if (bot.channelOverrides[channelId]) {
    workspaceId = bot.channelOverrides[channelId];
    source = 'override';
  } else if (bot.channelPolicy === 'configured-only') {
    throw new WorkspaceRouteRejectedError('Slack channel is not configured for this bot', 'channel_not_configured');
  } else if (bot.unmappedChannelPolicy === 'use-default' && bot.defaultWorkspace) {
    workspaceId = bot.defaultWorkspace;
    source = 'default';
  } else {
    throw new WorkspaceRouteRejectedError('Slack channel is not configured for this bot', 'channel_not_configured');
  }

  const workspace = workspaces[workspaceId];
  if (!workspace) {
    const code = source === 'thread' ? 'pinned_workspace_missing' : 'workspace_not_configured';
    throw new WorkspaceRouteRejectedError('Workspace is not configured for this request', code);
  }
  return { workspaceId, cwd: workspace.cwd, respondPolicy: workspace.respondPolicy ?? 'listed', source };
}

export function resolveWorkspaceForSkill({ normalizedConfig, workspaceId: explicitWorkspaceId }) {
  const workspaceId = explicitWorkspaceId || normalizedConfig.bot.defaultWorkspace;
  const source = explicitWorkspaceId ? 'skill' : 'default';
  const workspace = workspaceId ? normalizedConfig.workspaces[workspaceId] : null;
  if (!workspace) {
    throw new WorkspaceRouteRejectedError('Workspace is not configured for this scheduled skill', 'workspace_not_configured');
  }
  return { workspaceId, cwd: workspace.cwd, respondPolicy: workspace.respondPolicy ?? 'listed', source };
}
