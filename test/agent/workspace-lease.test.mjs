import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireWorkspaceLease,
  resolveWorkspaceLeaseDirectory,
} from '../../lib/agent/workspace/workspace-lease.mjs';
import { FileLockTimeoutError } from '../../lib/shared/file-lock.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const contenderScript = fileURLToPath(new URL('../fixtures/workspace-lease-contender.mjs', import.meta.url));

const dirs = [];
const fixture = () => { const path = mkdtempSync(join(tmpdir(), 'workspace-lease-')); dirs.push(path); return path; };
afterEach(() => dirs.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

describe('acquireWorkspaceLease', () => {
  it('uses one repository-owned default directory regardless of process cwd', () => {
    const first = resolveWorkspaceLeaseDirectory({ env: {}, cwd: '/tmp/listener' });
    const second = resolveWorkspaceLeaseDirectory({ env: {}, cwd: '/tmp/runner' });
    expect(first).toBe(second);
    expect(first).toMatch(/\/data\/workspace-leases$/);
  });

  it('allows only safe workspace IDs in lease paths', async () => {
    await expect(acquireWorkspaceLease('../escape', { directory: fixture() }))
      .rejects.toThrow('Invalid workspace ID');
  });

  it('keeps a live lease fresh with heartbeat and blocks a second holder', async () => {
    const directory = fixture();
    const first = await acquireWorkspaceLease('assistant', {
      directory, timeoutMs: 100, retryMs: 5, staleMs: 15, heartbeatMs: 5,
    });
    first.startHeartbeat();
    await new Promise((resolve) => setTimeout(resolve, 25));

    await expect(acquireWorkspaceLease('assistant', {
      directory, timeoutMs: 20, retryMs: 5, staleMs: 15,
    })).rejects.toBeInstanceOf(FileLockTimeoutError);
    first.stopHeartbeat();
    first.release();
  });

  it('reclaims a dead expired lease and releases only its own token', async () => {
    const directory = fixture();
    const path = join(directory, 'assistant.lease');
    writeFileSync(path, JSON.stringify({ pid: 99999999, token: 'dead', createdAt: 1 }));
    const lease = await acquireWorkspaceLease('assistant', {
      directory, timeoutMs: 100, retryMs: 5, staleMs: 0,
    });
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe(lease.token);
    lease.release();
    expect(() => readFileSync(path)).toThrow();
  });

  it('serializes listener-like and runner-like child processes', async () => {
    const directory = fixture();
    const eventsPath = join(directory, 'events.log');
    await Promise.all([
      execFileAsync(process.execPath, [contenderScript, directory, eventsPath, 'listener']),
      execFileAsync(process.execPath, [contenderScript, directory, eventsPath, 'runner']),
    ]);
    const events = readFileSync(eventsPath, 'utf8').trim().split('\n');
    expect(events.map((line) => line.split(':')[1])).toEqual(['start', 'end', 'start', 'end']);
  });
});
