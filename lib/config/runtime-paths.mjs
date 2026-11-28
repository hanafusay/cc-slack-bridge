import path from 'node:path';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

export function resolveRepoRoot({ startDirectory = moduleDirectory } = {}) {
  let current = path.resolve(startDirectory);
  while (true) {
    if (existsSync(path.join(current, 'package.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(moduleDirectory, '..');
    current = parent;
  }
}

export function resolveConfigPath({ env = process.env, repoRoot }) {
  return path.resolve(env.CC_SLACK_BRIDGE_CONFIG_PATH || path.join(repoRoot, 'schedule-config.json'));
}

export function resolveAllowlistPath({ env = process.env, repoRoot }) {
  return path.resolve(env.CC_SLACK_BRIDGE_ALLOWLIST_PATH || path.join(repoRoot, 'allowlist.json'));
}

export function resolveDataDir({ env = process.env, repoRoot = resolveRepoRoot() } = {}) {
  return path.resolve(env.CC_SLACK_BRIDGE_DATA_DIR || path.join(repoRoot, 'data'));
}

export function resolveLogDir({ env = process.env, repoRoot = resolveRepoRoot() } = {}) {
  return path.resolve(env.CC_SLACK_BRIDGE_LOG_DIR || path.join(repoRoot, 'logs'));
}

export function resolveDataFile(name, options = {}) {
  return path.join(resolveDataDir(options), name);
}
