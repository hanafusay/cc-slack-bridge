import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export class FileLockTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for file lock');
    this.name = 'FileLockTimeoutError';
    this.code = 'file_lock_timeout';
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLock(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return { value, mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

function removeReclaimOwner(directory, owner) {
  try { unlinkSync(`${directory}/${owner}`); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  try { rmdirSync(directory); } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function recoverReclaimer(directory) {
  let owners;
  try { owners = readdirSync(directory); } catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code !== 'ENOTDIR') throw error;
    const legacy = readLock(directory);
    if (legacy && !processIsAlive(legacy.value.pid)) {
      try { unlinkSync(directory); } catch (failure) {
        if (!['ENOENT', 'EISDIR', 'EPERM'].includes(failure.code)) throw failure;
      }
    }
    return;
  }
  if (owners.length === 0) {
    try { rmdirSync(directory); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    }
    return;
  }
  if (owners.length !== 1) return;
  const match = /^owner-(\d+)-[a-f0-9]+$/.exec(owners[0]);
  if (match && !processIsAlive(Number(match[1]))) removeReclaimOwner(directory, owners[0]);
}

function reclaimIfSafe(path, staleMs, now) {
  const directory = `${path}.reclaim`;
  const owner = `owner-${process.pid}-${randomBytes(16).toString('hex')}`;
  const staging = `${directory}.${owner}`;
  mkdirSync(staging, { mode: 0o700 });
  let published = false;
  try {
    writeFileSync(`${staging}/${owner}`, '', { mode: 0o600 });
    try {
      // Publish a nonempty directory atomically; stale cleanup can only remove an empty one.
      renameSync(staging, directory);
      published = true;
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code)) throw error;
      recoverReclaimer(directory);
      return false;
    }
    const current = readLock(path);
    if (!current || now - current.mtimeMs < staleMs || processIsAlive(current.value.pid)) return false;
    unlinkSync(path);
    return true;
  } finally {
    removeReclaimOwner(published ? directory : staging, owner);
  }
}

export async function acquireFileLock(path, {
  timeoutMs = 5_000,
  retryMs = 25,
  staleMs = 30_000,
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutMs;
  while (true) {
    const token = randomBytes(16).toString('hex');
    let descriptor;
    try {
      descriptor = openSync(path, 'wx', 0o600);
      writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token, createdAt: now() }));
      closeSync(descriptor);
      return {
        token,
        release() {
          const current = readLock(path);
          if (current?.value?.token === token) {
            try { unlinkSync(path); } catch {}
          }
        },
      };
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      if (error.code !== 'EEXIST') throw error;
      if (reclaimIfSafe(path, staleMs, now())) continue;
      if (now() >= deadline) throw new FileLockTimeoutError();
      await delay(Math.min(retryMs, Math.max(1, deadline - now())));
    }
  }
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

export function acquireFileLockSync(path, {
  timeoutMs = 5_000,
  retryMs = 25,
  staleMs = 30_000,
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutMs;
  while (true) {
    const token = randomBytes(16).toString('hex');
    let descriptor;
    try {
      descriptor = openSync(path, 'wx', 0o600);
      writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token, createdAt: now() }));
      closeSync(descriptor);
      return {
        token,
        release() {
          const current = readLock(path);
          if (current?.value?.token === token) {
            try { unlinkSync(path); } catch {}
          }
        },
      };
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      if (error.code !== 'EEXIST') throw error;
      if (reclaimIfSafe(path, staleMs, now())) continue;
      if (now() >= deadline) throw new FileLockTimeoutError();
      sleepSync(Math.min(retryMs, Math.max(1, deadline - now())));
    }
  }
}
