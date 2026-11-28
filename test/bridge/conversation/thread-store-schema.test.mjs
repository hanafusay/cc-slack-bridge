import { describe, expect, it } from 'vitest';
import {
  makeThreadKey,
  migrateLegacyThreadStore,
  ThreadStoreSchemaError,
} from '../../../lib/bridge/conversation/thread-store-schema.mjs';

describe('makeThreadKey', () => {
  it('uses channel and Slack thread timestamp together', () => {
    expect(makeThreadKey('C_ONE', '1786000000.123456')).toBe('C_ONE:1786000000.123456');
    expect(makeThreadKey('C_TWO', '1786000000.123456')).toBe('C_TWO:1786000000.123456');
  });
});

describe('migrateLegacyThreadStore', () => {
  it('moves legacy Claude and Codex sessions into independent engine slots', () => {
    const migrated = migrateLegacyThreadStore({
      '1786000000.123456': {
        channel: 'C_ONE', sessionId: 'claude-session', lastProcessedTs: '1786000010.000001',
        workspaceId: 'assistant', origin: 'user', createdAt: '2026-08-14T00:00:00Z',
      },
      '1786000001.123456': {
        channel: 'C_ONE', engine: 'codex', sessionId: 'codex-session',
        lastProcessedTs: '1786000020.000002', origin: 'user',
      },
    }, ({ workspaceId }) => workspaceId || 'assistant');

    expect(migrated['C_ONE:1786000000.123456']).toMatchObject({
      channel: 'C_ONE', threadTs: '1786000000.123456', workspaceId: 'assistant',
      sessions: { claude: { sessionId: 'claude-session', lastProcessedTs: '1786000010.000001' } },
    });
    expect(migrated['C_ONE:1786000001.123456']).toMatchObject({
      sessions: { codex: { sessionId: 'codex-session', lastProcessedTs: '1786000020.000002' } },
    });
  });

  it('keeps an already migrated entry with both engine sessions', () => {
    const entry = {
      channel: 'C_ONE', threadTs: '1786000000.123456', workspaceId: 'assistant',
      sessions: {
        claude: { sessionId: 'claude-session', lastProcessedTs: '1' },
        codex: { sessionId: 'codex-session', lastProcessedTs: '2' },
      },
    };
    expect(migrateLegacyThreadStore({ 'C_ONE:1786000000.123456': entry }, () => 'unused'))
      .toEqual({ 'C_ONE:1786000000.123456': entry });
  });

  it('rejects an unknown engine instead of silently dropping its session', () => {
    expect(() => migrateLegacyThreadStore({
      'C_ONE:1786000000.123456': {
        channel: 'C_ONE', threadTs: '1786000000.123456',
        sessions: { future_engine: { sessionId: 'do-not-drop' } },
      },
    })).toThrow('Thread store migration validation failed');
  });

  it.each([
    ['non-object root', [], 'invalid_root'],
    ['missing channel', { '1.0': { sessionId: 'do-not-expose' } }, 'invalid_entry'],
    ['missing session id', { '1.0': { channel: 'C_ONE' } }, 'invalid_entry'],
  ])('rejects %s with a fixed error that does not expose stored values', (_name, input, code) => {
    let error;
    try { migrateLegacyThreadStore(input, () => 'assistant'); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ThreadStoreSchemaError);
    expect(error.code).toBe(code);
    expect(error.message).toBe('Thread store migration validation failed');
    expect(error.message).not.toContain('do-not-expose');
  });
});
