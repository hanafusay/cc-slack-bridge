import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { createThreadStore } from '../../../lib/bridge/conversation/thread-store.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const writerScript = fileURLToPath(new URL('../../fixtures/thread-store-writer.mjs', import.meta.url));

const directories = [];
function storeFixture(initial = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'thread-store-'));
  directories.push(directory);
  const filePath = join(directory, 'threads.json');
  writeFileSync(filePath, `${JSON.stringify(initial, null, 2)}\n`);
  return { filePath, store: createThreadStore({ filePath }) };
}
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

describe('thread store engine ledger', () => {
  it('fails closed on an unsupported store instead of silently starting a new session', async () => {
    const { filePath, store } = storeFixture({
      '1.000001': {
        channel: 'C_ONE', sessionId: 'secret-legacy-session', engine: 'claude',
      },
    });
    const original = readFileSync(filePath, 'utf8');

    expect(() => store.getThread('C_ONE', '1.000001'))
      .toThrow('Thread store format is invalid');
    await expect(store.saveThread('C_TWO', '2.000002', {
      workspaceId: 'assistant', sessions: { claude: { sessionId: 'new-session' } },
    })).rejects.toThrow('Thread store format is invalid');
    expect(readFileSync(filePath, 'utf8')).toBe(original);

    try { store.getThread('C_ONE', '1.000001'); } catch (error) {
      expect(error.message).not.toContain('secret-legacy-session');
    }
  });

  it('keeps the same Slack timestamp separate for each channel', async () => {
    const { store } = storeFixture();
    await store.saveThread('C_ONE', '1.000001', {
      workspaceId: 'assistant', sessions: { claude: { sessionId: 'claude-one' } },
    });
    await store.saveThread('C_TWO', '1.000001', {
      workspaceId: 'travel', sessions: { claude: { sessionId: 'claude-two' } },
    });

    expect(store.getThread('C_ONE', '1.000001').sessions.claude.sessionId).toBe('claude-one');
    expect(store.getThread('C_TWO', '1.000001').sessions.claude.sessionId).toBe('claude-two');
  });

  it('merges one engine session without deleting the other engine', async () => {
    const { store } = storeFixture();
    await store.saveThread('C_ONE', '1.000001', {
      workspaceId: 'assistant',
      sessions: { claude: { sessionId: 'claude-session', lastProcessedTs: '1.1' } },
    });
    await store.saveThread('C_ONE', '1.000001', {
      sessions: { codex: { sessionId: 'codex-session', lastProcessedTs: '1.2' } },
    });
    await store.saveThread('C_ONE', '1.000001', {
      sessions: { claude: { sessionId: 'claude-updated', lastProcessedTs: '1.3' } },
    });

    expect(store.getThread('C_ONE', '1.000001').sessions).toEqual({
      claude: { sessionId: 'claude-updated', lastProcessedTs: '1.3' },
      codex: { sessionId: 'codex-session', lastProcessedTs: '1.2' },
    });
  });

  it('clears only the selected engine session', async () => {
    const { store } = storeFixture({
      'C_ONE:1.000001': {
        channel: 'C_ONE', threadTs: '1.000001', workspaceId: 'assistant',
        sessions: { claude: { sessionId: 'claude' }, codex: { sessionId: 'codex' } },
      },
    });

    await store.clearEngineSession('C_ONE', '1.000001', 'codex');

    expect(store.getThread('C_ONE', '1.000001').sessions).toEqual({
      claude: { sessionId: 'claude' },
    });
  });

  it('writes complete JSON through an atomic replacement', async () => {
    const { filePath, store } = storeFixture();
    await store.saveThread('C_ONE', '1.000001', {
      workspaceId: 'assistant', sessions: { claude: { sessionId: 'session' } },
    });
    expect(JSON.parse(readFileSync(filePath, 'utf8'))['C_ONE:1.000001']).toBeTruthy();
  });

  it('rejects an invalid update before it can replace the valid store', async () => {
    const { filePath, store } = storeFixture({
      'C_ONE:1.000001': {
        channel: 'C_ONE', threadTs: '1.000001', workspaceId: 'assistant',
        sessions: { claude: { sessionId: 'valid-session' } },
      },
    });
    const original = readFileSync(filePath, 'utf8');

    await expect(store.saveThread('C_ONE', '1.000001', {
      sessions: { claude: { sessionId: '' } },
    })).rejects.toThrow('Thread store update rejected');
    expect(readFileSync(filePath, 'utf8')).toBe(original);
  });

  it('preserves both updates from two simultaneous Node processes', async () => {
    const { filePath, store } = storeFixture();
    const node = process.execPath;

    await Promise.all([
      execFileAsync(node, [writerScript, filePath, 'C_ONE', '1.000001', 'session-one']),
      execFileAsync(node, [writerScript, filePath, 'C_TWO', '1.000002', 'session-two']),
    ]);

    expect(store.getThread('C_ONE', '1.000001').sessions.claude.sessionId).toBe('session-one');
    expect(store.getThread('C_TWO', '1.000002').sessions.claude.sessionId).toBe('session-two');
  });
});
