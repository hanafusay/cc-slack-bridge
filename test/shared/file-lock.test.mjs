import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireFileLock, acquireFileLockSync, FileLockTimeoutError } from '../../lib/shared/file-lock.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const contenderScript = fileURLToPath(new URL('../fixtures/file-lock-contender.mjs', import.meta.url));

const directories = [];
function lockPath() {
  const directory = mkdtempSync(join(tmpdir(), 'cc-file-lock-'));
  directories.push(directory);
  return join(directory, 'store.lock');
}
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

describe('acquireFileLock', () => {
  it('does not steal a lock owned by a live process', async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: process.pid, token: 'owner', createdAt: Date.now() - 60_000 }));

    await expect(acquireFileLock(path, { timeoutMs: 20, retryMs: 5, staleMs: 10 }))
      .rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe('owner');
  });

  it('reclaims only an expired lock whose process is gone', async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 99999999, token: 'dead', createdAt: Date.now() - 60_000 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);

    const lock = await acquireFileLock(path, { timeoutMs: 100, retryMs: 5, staleMs: 10 });
    expect(JSON.parse(readFileSync(path, 'utf8')).token).not.toBe('dead');
    lock.release();
    expect(() => readFileSync(path)).toThrow();
  });

  it('does not remove a replacement lock when the release token differs', async () => {
    const path = lockPath();
    const lock = await acquireFileLock(path);
    writeFileSync(path, JSON.stringify({ pid: process.pid, token: 'replacement', createdAt: Date.now() }));
    lock.release();
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe('replacement');
  });

  it('waits for an existing reclaimer before removing a dead owner lock', async () => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 99999999, token: 'dead' }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    writeFileSync(`${path}.reclaim`, JSON.stringify({ pid: process.pid }));

    await expect(acquireFileLock(path, { timeoutMs: 20, retryMs: 5, staleMs: 1 }))
      .rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(() => acquireFileLockSync(path, { timeoutMs: 20, retryMs: 5, staleMs: 1 }))
      .toThrow(FileLockTimeoutError);
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe('dead');

    unlinkSync(`${path}.reclaim`);
    const lock = acquireFileLockSync(path, { timeoutMs: 100, staleMs: 1 });
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe(lock.token);
    lock.release();
  });

  it.each(['directory', 'legacy file'])('recovers after a %s reclaimer dies', async (kind) => {
    const path = lockPath();
    writeFileSync(path, JSON.stringify({ pid: 99999999, token: 'dead' }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    if (kind === 'directory') {
      mkdirSync(`${path}.reclaim`);
      writeFileSync(`${path}.reclaim/owner-99999999-abcd`, '');
    } else {
      writeFileSync(`${path}.reclaim`, JSON.stringify({ pid: 99999999 }));
    }
    const lock = await acquireFileLock(path, { timeoutMs: 200, retryMs: 1, staleMs: 1 });
    expect(JSON.parse(readFileSync(path, 'utf8')).token).toBe(lock.token);
    lock.release();
  });

  it.each(['async', 'sync'])('serializes two %s processes that simultaneously reclaim one dead lock', async (mode) => {
    const path = lockPath();
    const eventsPath = `${path}.events`;
    writeFileSync(path, JSON.stringify({ pid: 99999999, token: 'dead', createdAt: Date.now() - 60_000 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);

    await Promise.all([
      execFileAsync(process.execPath, [contenderScript, path, eventsPath, 'one', mode]),
      execFileAsync(process.execPath, [contenderScript, path, eventsPath, 'two', mode]),
    ]);

    const events = readFileSync(eventsPath, 'utf8').trim().split('\n');
    expect(events).toHaveLength(4);
    expect(events[0].split(':')[1]).toBe('start');
    expect(events[1].split(':')[1]).toBe('end');
    expect(events[2].split(':')[1]).toBe('start');
    expect(events[3].split(':')[1]).toBe('end');
  });
});
