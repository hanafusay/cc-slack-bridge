#!/usr/bin/env node

import {
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateLegacyThreadStore } from '../../lib/bridge/conversation/thread-store-schema.mjs';

function syncDirectory(directory) {
  const descriptor = openSync(directory, 'r');
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

export function migrateThreadStoreFile({
  filePath,
  timestamp = new Date().toISOString().replaceAll(':', '-'),
  resolveWorkspaceId = () => undefined,
}) {
  const directory = dirname(filePath);
  const backupPath = `${filePath}.backup-${timestamp}`;
  const tempPath = join(directory, `.threads-migration-${process.pid}-${Date.now()}.tmp`);
  let tempDescriptor;
  try {
    const original = readFileSync(filePath, 'utf8');
    let parsed;
    try { parsed = JSON.parse(original); } catch { throw new Error('invalid_json'); }
    const migrated = migrateLegacyThreadStore(parsed, resolveWorkspaceId);

    copyFileSync(filePath, backupPath, constants.COPYFILE_EXCL);
    const backupDescriptor = openSync(backupPath, 'r');
    try { fsyncSync(backupDescriptor); } finally { closeSync(backupDescriptor); }

    tempDescriptor = openSync(tempPath, 'wx', 0o600);
    writeFileSync(tempDescriptor, `${JSON.stringify(migrated, null, 2)}\n`, 'utf8');
    fsyncSync(tempDescriptor);
    closeSync(tempDescriptor);
    tempDescriptor = undefined;
    renameSync(tempPath, filePath);
    syncDirectory(directory);
    return { backupPath, entryCount: Object.keys(migrated).length };
  } catch {
    if (tempDescriptor !== undefined) closeSync(tempDescriptor);
    try { unlinkSync(tempPath); } catch {}
    throw new Error('Thread store migration failed');
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const filePath = process.argv[2];
  if (!filePath) {
    process.stderr.write('Usage: migrate-thread-store.mjs /absolute/path/to/threads.json\n');
    process.exitCode = 2;
  } else {
    try {
      const result = migrateThreadStoreFile({ filePath });
      process.stdout.write(`Thread store migrated: ${result.entryCount} entries; backup=${result.backupPath}\n`);
    } catch (error) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
