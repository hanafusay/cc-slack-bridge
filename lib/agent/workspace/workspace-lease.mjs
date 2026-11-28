import { mkdirSync, readFileSync, utimesSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireFileLock } from '../../shared/file-lock.mjs';
import { resolveDataDir } from '../../config/runtime-paths.mjs';

const WORKSPACE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MODULE_DIRECTORY = dirname(fileURLToPath(import.meta.url));

export function resolveWorkspaceLeaseDirectory({ env = process.env } = {}) {
  const configured = env.CC_SLACK_BRIDGE_LEASE_DIR;
  if (configured) {
    if (!isAbsolute(configured)) throw new Error('Workspace lease directory must be absolute');
    return configured;
  }
  return join(resolveDataDir(), 'workspace-leases');
}

export async function acquireWorkspaceLease(workspaceId, {
  directory = resolveWorkspaceLeaseDirectory(),
  heartbeatMs = 5_000,
  timeoutMs = 45 * 60_000,
  retryMs = 250,
  staleMs = 60_000,
  ...lockOptions
} = {}) {
  if (!WORKSPACE_ID.test(workspaceId)) throw new Error('Invalid workspace ID');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${workspaceId}.lease`);
  const lock = await acquireFileLock(path, { timeoutMs, retryMs, staleMs, ...lockOptions });
  let timer;

  const heartbeat = () => {
    try {
      const current = JSON.parse(readFileSync(path, 'utf8'));
      if (current.token !== lock.token) return;
      const now = new Date();
      utimesSync(path, now, now);
    } catch {}
  };

  return {
    token: lock.token,
    startHeartbeat() {
      if (!timer) timer = setInterval(heartbeat, heartbeatMs).unref();
    },
    stopHeartbeat() {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    release() {
      if (timer) clearInterval(timer);
      timer = undefined;
      lock.release();
    },
  };
}
