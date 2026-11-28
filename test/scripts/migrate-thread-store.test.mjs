import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { migrateThreadStoreFile } from '../../scripts/migrations/migrate-thread-store.mjs';

const tempDirectories = [];

function fixture(contents) {
  const directory = mkdtempSync(join(tmpdir(), 'thread-store-migration-'));
  tempDirectories.push(directory);
  const filePath = join(directory, 'threads.json');
  writeFileSync(filePath, contents);
  return { directory, filePath };
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('migrateThreadStoreFile', () => {
  it('leaves one backup and atomically replaces a valid legacy store', () => {
    const original = JSON.stringify({
      '1786000000.123456': { channel: 'C_ONE', sessionId: 'session-one', engine: 'claude' },
    }, null, 2);
    const { directory, filePath } = fixture(original);

    const result = migrateThreadStoreFile({
      filePath,
      timestamp: '2026-08-14T01-02-03.000Z',
      resolveWorkspaceId: () => 'assistant',
    });

    expect(result.backupPath).toBe(join(directory, 'threads.json.backup-2026-08-14T01-02-03.000Z'));
    expect(readFileSync(result.backupPath, 'utf8')).toBe(original);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      'C_ONE:1786000000.123456': {
        channel: 'C_ONE', threadTs: '1786000000.123456', workspaceId: 'assistant',
        sessions: { claude: { sessionId: 'session-one' } },
      },
    });
  });

  it('preserves an explicit legacy workspace ID without requiring a custom resolver', () => {
    const original = JSON.stringify({
      '1786000000.123456': {
        channel: 'C_ONE', sessionId: 'session-one', engine: 'claude', workspaceId: 'assistant',
      },
    }, null, 2);
    const { filePath } = fixture(original);

    migrateThreadStoreFile({ filePath, timestamp: 'preserve-workspace' });

    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      'C_ONE:1786000000.123456': {
        workspaceId: 'assistant',
        sessions: { claude: { sessionId: 'session-one' } },
      },
    });
  });

  it('never overwrites the first backup when the timestamp is reused', () => {
    const original = JSON.stringify({
      '1786000000.123456': { channel: 'C_ONE', sessionId: 'session-one' },
    }, null, 2);
    const { filePath } = fixture(original);
    const first = migrateThreadStoreFile({ filePath, timestamp: 'fixed' });
    const migrated = readFileSync(filePath, 'utf8');

    expect(() => migrateThreadStoreFile({ filePath, timestamp: 'fixed' }))
      .toThrow('Thread store migration failed');
    expect(readFileSync(first.backupPath, 'utf8')).toBe(original);
    expect(readFileSync(filePath, 'utf8')).toBe(migrated);
  });

  it.each([
    ['invalid JSON', '{not-json'],
    ['invalid entry', JSON.stringify({ '1.0': { sessionId: 'secret-session-id' } })],
  ])('does not replace the source or expose stored values for %s', (_name, original) => {
    const { filePath } = fixture(original);

    expect(() => migrateThreadStoreFile({ filePath, timestamp: 'fixed' }))
      .toThrow('Thread store migration failed');
    expect(readFileSync(filePath, 'utf8')).toBe(original);
    try {
      migrateThreadStoreFile({ filePath, timestamp: 'fixed' });
    } catch (error) {
      expect(error.message).not.toContain('secret-session-id');
      expect(error.message).not.toContain('{not-json');
    }
  });
});
