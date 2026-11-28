import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

function requireCondition(condition, message) {
  if (!condition) throw new Error(`Mac agent safety: ${message}`);
}

function requireStringArrays(object, keys) {
  for (const key of keys) {
    requireCondition(Array.isArray(object?.[key]) && object[key].every(value => typeof value === 'string'), `${key} must be a string array`);
  }
}

export function resolvePython3Command({
  platform = process.platform,
  existsSyncFn = existsSync,
} = {}) {
  if (platform !== 'darwin') return 'python3';
  if (existsSyncFn('/opt/homebrew/bin/python3')) return '/opt/homebrew/bin/python3';
  if (existsSyncFn('/usr/bin/python3')) return '/usr/bin/python3';
  return 'python3';
}

const PARSE_CODEX_PROFILE = `import json,sys,tomllib

def inline(value):
    if isinstance(value, dict):
        return "{" + ", ".join(json.dumps(key, ensure_ascii=False) + "=" + inline(item) for key,item in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ", ".join(inline(item) for item in value) + "]"
    if isinstance(value, (str, bool, int, float)):
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    raise ValueError("Unsupported policy value")

config = tomllib.loads(sys.stdin.read())
policy = {key: config[key] for key in ("allow_login_shell", "default_permissions", "approval_policy", "features", "permissions") if key in config}
overrides = [key + "=" + inline(value) for key,value in policy.items()]
if tomllib.loads("\\n".join(overrides)) != policy:
    raise ValueError("Policy serialization mismatch")
print(json.dumps({"config": config, "overrides": overrides}))
`;

const LOCAL_MCP_SERVER_FIELDS = new Set(['name', 'root', 'entrypoint', 'executable', 'args', 'env']);
const LOCAL_MCP_SERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LOCAL_MCP_ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

function pathInside(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function requirePlainObject(value, message) {
  requireCondition(value !== null && typeof value === 'object' && !Array.isArray(value), message);
}

function loadLocalMcpServerDefinitions(policy) {
  const definitions = policy.localMcpServers ?? [];
  requireCondition(Array.isArray(definitions), 'localMcpServers must be an array');
  const repositoriesRoot = realpathSync(policy.repositoriesRoot);
  const servers = [];
  const names = new Set();
  const roots = new Set();
  for (const definition of definitions) {
    requirePlainObject(definition, 'localMcpServers entries must be objects');
    for (const key of Object.keys(definition)) {
      requireCondition(LOCAL_MCP_SERVER_FIELDS.has(key), `unknown local MCP field: ${key}`);
    }
    requireCondition(typeof definition.name === 'string' && LOCAL_MCP_SERVER_NAME.test(definition.name)
      && !names.has(definition.name), 'local MCP names must be unique safe identifiers');
    requireCondition(typeof definition.root === 'string' && definition.root.trim(), 'local MCP root is required');
    requireCondition(typeof definition.entrypoint === 'string' && definition.entrypoint.trim()
      && !path.isAbsolute(definition.entrypoint), 'local MCP entrypoint must be a relative path');

    const rootInput = path.resolve(policy.repositoriesRoot, definition.root);
    const rootStat = lstatSync(rootInput);
    requireCondition(rootStat.isDirectory() && !rootStat.isSymbolicLink(), 'local MCP root must be a real directory');
    const root = realpathSync(rootInput);
    requireCondition(pathInside(repositoriesRoot, root) && !roots.has(root), 'local MCP roots must be unique paths beneath repositoriesRoot');
    const entrypoint = path.resolve(root, definition.entrypoint);
    requireCondition(pathInside(root, entrypoint), 'local MCP entrypoint must remain within its root');
    const entrypointStat = lstatSync(entrypoint);
    requireCondition(entrypointStat.isFile() && !entrypointStat.isSymbolicLink(), 'local MCP entrypoint must be a real file');

    const executable = definition.executable ?? '/opt/homebrew/opt/node@24/bin/node';
    requireCondition(typeof executable === 'string' && path.isAbsolute(executable), 'local MCP executable must be an absolute path');
    const args = definition.args ?? [];
    requireCondition(Array.isArray(args) && args.every(value => typeof value === 'string'), 'local MCP args must be a string array');
    const environment = definition.env ?? { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LC_ALL: 'C.UTF-8' };
    requirePlainObject(environment, 'local MCP env must be an object');
    for (const [key, value] of Object.entries(environment)) {
      requireCondition(LOCAL_MCP_ENV_NAME.test(key) && key !== 'HOME' && typeof value === 'string'
        && !value.includes('\n') && !value.includes('\r'), 'local MCP env entries must be safe strings');
    }

    const command = ['/usr/bin/env', '-i', `HOME=${homedir()}`,
      ...Object.entries(environment).map(([key, value]) => `${key}=${value}`),
      executable, entrypoint, ...args];
    names.add(definition.name);
    roots.add(root);
    servers.push({ name: definition.name, root, entrypoint, command });
  }
  return servers;
}

export function loadMacAgentSafety({
  platform = process.env.CC_SLACK_BRIDGE_PLATFORM,
  policyPath = process.env.CC_SLACK_BRIDGE_MAC_SAFETY_POLICY_PATH?.trim() || path.join(homedir(), '.config/cc-slack-bridge/mac-agent-safety.json'),
  cwd = process.cwd(),
} = {}) {
  const policy = JSON.parse(readFileSync(policyPath, 'utf8'));
  for (const key of ['claudeSettingsPath', 'codexProfile', 'repositoriesRoot']) {
    requireCondition(typeof policy[key] === 'string' && policy[key].trim(), `policy requires ${key}`);
  }
  requireCondition(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(policy.codexProfile)
    && path.isAbsolute(policy.claudeSettingsPath) && path.isAbsolute(policy.repositoriesRoot), 'invalid profile or paths');
  const additionalWorkingDirectories = policy.additionalWorkingDirectories ?? [];
  requireCondition(policy.additionalWorkingDirectories !== null && Array.isArray(additionalWorkingDirectories)
    && additionalWorkingDirectories.every(directory => typeof directory === 'string' && path.isAbsolute(directory)),
  'additionalWorkingDirectories must contain absolute directory paths');
  const allowedWorkingDirectories = [policy.repositoriesRoot, ...additionalWorkingDirectories].map(directory => {
    requireCondition(statSync(directory).isDirectory(), 'working directory roots must be directories');
    return realpathSync(directory);
  });
  const profilePath = path.join(homedir(), '.codex', `${policy.codexProfile}.config.toml`);
  for (const file of [policy.claudeSettingsPath, profilePath, policy.repositoriesRoot]) accessSync(file, constants.R_OK);

  const settings = JSON.parse(readFileSync(policy.claudeSettingsPath, 'utf8'));
  requireCondition(Array.isArray(settings.allowedMcpServers) && settings.allowedMcpServers.length > 0,
    'allowedMcpServers must be a nonempty server allowlist');
  const localMcpServers = loadLocalMcpServerDefinitions(policy);
  const enabledLocalMcpServers = [];
  const claudeMcpServers = {};
  for (const server of settings.allowedMcpServers) {
    if (server && Object.keys(server).length === 1 && Array.isArray(server.serverCommand)) {
      const localServer = localMcpServers.find(candidate =>
        JSON.stringify(candidate.command) === JSON.stringify(server.serverCommand));
      requireCondition(localServer, 'local MCP must match a configured clean-environment command');
      requireCondition(settings.sandbox?.filesystem?.denyWrite?.includes(localServer.root)
        && ['Edit', 'Write'].every(tool => settings.permissions?.deny?.includes(`${tool}(/${localServer.root}/**)`)),
      'local MCP source must be protected from agent writes');
      requireCondition(existsSync(localServer.entrypoint), 'local MCP entrypoint must exist');
      requireCondition(!lstatSync(localServer.root).isSymbolicLink()
        && realpathSync(localServer.entrypoint).startsWith(`${realpathSync(localServer.root)}${path.sep}`),
      'local MCP entrypoint must remain within its protected repository');
      claudeMcpServers[localServer.name] = { command: localServer.command[0], args: localServer.command.slice(1) };
      enabledLocalMcpServers.push(localServer);
      continue;
    }
    requireCondition(server && Object.keys(server).length === 1 && typeof server.serverUrl === 'string',
      'MCP servers must specify only serverUrl');
    let url;
    try { url = new URL(server.serverUrl); } catch { throw new Error('Mac agent safety: invalid MCP URL'); }
    requireCondition(url.protocol === 'https:' && url.hostname && !server.serverUrl.includes('*')
      && !url.username && !url.password && !url.search && !url.hash,
    'MCP URLs must use HTTPS without wildcards or credentials');
  }
  const sandbox = settings.sandbox;
  requireCondition(sandbox?.enabled === true && sandbox.failIfUnavailable === true
    && sandbox.allowUnsandboxedCommands === false && sandbox.autoAllowBashIfSandboxed === true
    && [undefined, false].includes(sandbox.filesystem?.disabled), 'Claude sandbox must remain enabled and fail closed');
  requireCondition(sandbox.excludedCommands === undefined
    || (Array.isArray(sandbox.excludedCommands) && sandbox.excludedCommands.length === 0), 'Claude excludedCommands must be empty');
  requireCondition(settings.permissions?.defaultMode === 'dontAsk'
    && settings.permissions.blockReadsOutsideWorkingDirectories === true, 'Claude permissions must reject unapproved access');
  requireStringArrays(settings.permissions, ['allow', 'deny']);
  requireCondition(settings.permissions.deny.length > 0, 'Claude deny rules must be present');
  requireStringArrays(sandbox.filesystem, ['allowRead', 'denyRead', 'allowWrite', 'denyWrite']);
  requireCondition(sandbox.filesystem.denyRead.length > 0 && sandbox.filesystem.denyWrite.length > 0, 'Claude protected paths must be present');
  requireStringArrays(sandbox.network, ['allowedDomains']);
  requireCondition(sandbox.network.strictAllowlist === true, 'Claude network restrictions must be explicit');

  const parsed = spawnSync(resolvePython3Command(),
    ['-I', '-c', PARSE_CODEX_PROFILE], {
      input: readFileSync(profilePath, 'utf8'), encoding: 'utf8', timeout: 3000,
      maxBuffer: 1024 * 1024, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    });
  requireCondition(!parsed.error && parsed.status === 0, 'Codex profile cannot be parsed by Python tomllib');
  const { config: codex, overrides: codexConfigOverrides } = JSON.parse(parsed.stdout);
  const permissions = codex.permissions?.[codex.default_permissions];
  requireCondition(codex.sandbox_mode === undefined && codex.approval_policy === 'never'
    && codex.allow_login_shell === false
    && typeof codex.default_permissions === 'string' && permissions?.filesystem?.[':root'] === 'deny'
    && permissions.filesystem[':minimal'] === 'read', 'Codex permission profile must deny unspecified filesystem access');
  for (const localServer of enabledLocalMcpServers) {
    requireCondition(['read', 'deny'].includes(permissions.filesystem[localServer.root])
      && Object.entries(permissions.filesystem).every(([directory, access]) =>
        !directory.startsWith(`${localServer.root}${path.sep}`) || access !== 'write'),
    'Codex must also protect local MCP source from writes');
  }
  requireCondition(Object.values(permissions.filesystem).every(access => ['deny', 'read', 'write'].includes(access)), 'Codex filesystem access is invalid');

  const workingDirectory = realpathSync(cwd);
  requireCondition(allowedWorkingDirectories.some(directory => {
    const relative = path.relative(directory, workingDirectory);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }), 'cwd must be beneath an allowed working directory');
  const userConfig = path.join(realpathSync(homedir()), '.codex/config.toml');
  for (let ancestor = workingDirectory; ; ancestor = path.dirname(ancestor)) {
    const projectConfig = path.join(ancestor, '.codex/config.toml');
    requireCondition(projectConfig === userConfig || !existsSync(projectConfig), 'project .codex/config.toml must be absent');
    if (ancestor === path.dirname(ancestor)) break;
  }
  return { ...policy, codexConfigOverrides, ...(Object.keys(claudeMcpServers).length ? { claudeMcpServers } : {}) };
}
