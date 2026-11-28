/**
 * direct-receipt-store.mjs — direct job の処理済み/処理中 receipt を永続化する。
 * 通常の会話承認（ボタン操作の途中状態）とは別責務だが、既存の人間が読めるJSON形式と
 * pending-approvals.json の保存先は互換性のため変えない。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { acquireFileLockSync } from '../../shared/file-lock.mjs';
import { resolveDataFile } from '../../config/runtime-paths.mjs';

export const DIRECT_DONE_TTL_MS = 15 * 24 * 60 * 60 * 1000;
export const STALE_PROCESSING_MS = 10 * 60 * 1000;
const DURABLE_STATES = new Set(['direct_processing', 'direct_done']);

export function createDirectReceiptStore({
  filePath = resolveDataFile('pending-approvals.json'),
  memory = new Map(),
  now = () => Date.now(),
} = {}) {
  function readFileEntries({ strict = false } = {}) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Direct receipt file must contain an object');
      return parsed;
    } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  function writeFileEntries(entries) {
    mkdirSync(dirname(filePath), { recursive: true });
    const temporaryFile = `${filePath}.${process.pid}.${now()}.tmp`;
    writeFileSync(temporaryFile, JSON.stringify(entries, null, 2), 'utf8');
    renameSync(temporaryFile, filePath);
  }

  function updateEntries(mutator) {
    mkdirSync(dirname(filePath), { recursive: true });
    const lock = acquireFileLockSync(`${filePath}.lock`, { timeoutMs: 5_000, retryMs: 10, staleMs: 30_000 });
    try {
      const entries = readFileEntries({ strict: true }) || {};
      const result = mutator(entries);
      writeFileEntries(entries);
      return result;
    } finally {
      lock.release();
    }
  }

  return {
    filePath,
    memory,
    get(id) {
      const fileEntry = readFileEntries()?.[id];
      const memoryEntry = memory.get(id);
      const entry = fileEntry?.state === 'direct_done' ? fileEntry : memoryEntry || fileEntry;
      if (!entry) return null;
      if (now() - entry.createdAt > (entry.state === 'direct_done' ? DIRECT_DONE_TTL_MS : Infinity)) {
        memory.delete(id);
        return null;
      }
      return entry;
    },
    save(id, data, { requireDisk = false } = {}) {
      if (!DURABLE_STATES.has(data?.state)) throw new Error('direct receipt state must be direct_processing or direct_done');
      const entry = { ...data, createdAt: now() };
      try {
        updateEntries((entries) => { entries[id] = entry; });
      } catch (error) {
        if (requireDisk) throw error;
      }
      memory.set(id, entry);
    },
    delete(id) {
      const existedInMemory = memory.delete(id);
      if (!existedInMemory && !readFileEntries()?.[id]) return;
      try {
        updateEntries((entries) => { delete entries[id]; });
      } catch {}
    },
    cleanupOrphanedProcessing(logger) {
      let count = 0;
      try {
        updateEntries((entries) => {
          for (const [id, entry] of Object.entries(entries)) {
            if (entry.state === 'direct_processing') {
              delete entries[id];
              memory.delete(id);
              count += 1;
            }
          }
        });
        if (count) logger?.info(`Cleaned up ${count} orphaned direct_processing entries (previous process died mid-run)`);
      } catch {}
      return count;
    },
    isStaleProcessing(entry) {
      return !!entry && entry.state === 'direct_processing' && now() - entry.createdAt > STALE_PROCESSING_MS;
    },
    _test: { readFileEntries, writeFileEntries },
  };
}

export const directReceiptStore = createDirectReceiptStore();
