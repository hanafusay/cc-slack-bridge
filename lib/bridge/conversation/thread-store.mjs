/**
 * Slack thread -> workspace and per-engine session ledger.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { acquireFileLock } from '../../shared/file-lock.mjs';
import { resolveDataFile } from '../../config/runtime-paths.mjs';
import {
  makeThreadKey,
  ThreadStoreSchemaError,
  validateCurrentThreadStore,
} from './thread-store-schema.mjs';

const DEFAULT_FILE = resolveDataFile('threads.json');

function readStore(filePath) {
  try {
    const value = JSON.parse(readFileSync(filePath, 'utf8'));
    return validateCurrentThreadStore(value);
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    if (error instanceof ThreadStoreSchemaError) {
      throw new Error('Thread store migration required');
    }
    throw new Error('Thread store could not be read');
  }
}

function syncDirectory(directory) {
  const descriptor = openSync(directory, 'r');
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function writeStore(filePath, data) {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  const descriptor = openSync(tempPath, 'wx', 0o600);
  try {
    writeFileSync(descriptor, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(tempPath, filePath);
  syncDirectory(directory);
}

export function createThreadStore({ filePath = DEFAULT_FILE, lockOptions } = {}) {
  const lockPath = `${filePath}.lock`;

  async function update(mutator) {
    mkdirSync(dirname(filePath), { recursive: true });
    const lock = await acquireFileLock(lockPath, lockOptions);
    try {
      const data = readStore(filePath);
      mutator(data);
      try {
        validateCurrentThreadStore(data);
      } catch (error) {
        if (error instanceof ThreadStoreSchemaError) {
          throw new Error('Thread store update rejected');
        }
        throw error;
      }
      writeStore(filePath, data);
    } finally {
      lock.release();
    }
  }

  return {
    getThread(channelId, threadTs) {
      return readStore(filePath)[makeThreadKey(channelId, threadTs)] || null;
    },

    async saveThread(channelId, threadTs, patch) {
      await update((data) => {
        const key = makeThreadKey(channelId, threadTs);
        const previous = data[key] || { channel: channelId, threadTs, sessions: {} };
        data[key] = {
          ...previous,
          ...patch,
          channel: channelId,
          threadTs,
          sessions: {
            ...(previous.sessions || {}),
            ...(patch.sessions || {}),
          },
        };
      });
    },

    async clearEngineSession(channelId, threadTs, engine) {
      await update((data) => {
        const entry = data[makeThreadKey(channelId, threadTs)];
        if (!entry?.sessions) return;
        delete entry.sessions[engine];
      });
    },

    async removeThread(channelId, threadTs) {
      await update((data) => { delete data[makeThreadKey(channelId, threadTs)]; });
    },

    getAllChannels() {
      return [...new Set(Object.values(readStore(filePath)).map((entry) => entry.channel).filter(Boolean))];
    },
  };
}

const defaultStore = createThreadStore();
export const getThread = defaultStore.getThread;
export const saveThread = defaultStore.saveThread;
export const clearEngineSession = defaultStore.clearEngineSession;
export const removeThread = defaultStore.removeThread;
export const getAllChannels = defaultStore.getAllChannels;
