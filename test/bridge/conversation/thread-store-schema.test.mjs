import { describe, expect, it } from 'vitest';
import {
  makeThreadKey,
  ThreadStoreSchemaError,
  validateCurrentThreadStore,
} from '../../../lib/bridge/conversation/thread-store-schema.mjs';

describe('makeThreadKey', () => {
  it('uses channel and Slack thread timestamp together', () => {
    expect(makeThreadKey('C_ONE', '1786000000.123456')).toBe('C_ONE:1786000000.123456');
    expect(makeThreadKey('C_TWO', '1786000000.123456')).toBe('C_TWO:1786000000.123456');
  });
});

describe('validateCurrentThreadStore', () => {
  it('accepts an entry with independent Claude and Codex sessions', () => {
    const entry = {
      channel: 'C_ONE', threadTs: '1786000000.123456', workspaceId: 'assistant',
      sessions: {
        claude: { sessionId: 'claude-session', lastProcessedTs: '1' },
        codex: { sessionId: 'codex-session', lastProcessedTs: '2' },
      },
    };
    const data = { 'C_ONE:1786000000.123456': entry };

    expect(validateCurrentThreadStore(data)).toBe(data);
  });

  it('rejects an unknown engine instead of silently dropping its session', () => {
    expect(() => validateCurrentThreadStore({
      'C_ONE:1786000000.123456': {
        channel: 'C_ONE', threadTs: '1786000000.123456',
        sessions: { future_engine: { sessionId: 'do-not-drop' } },
      },
    })).toThrow('Thread store validation failed');
  });

  it.each([
    ['non-object root', [], 'invalid_root'],
    ['missing channel', { 'C_ONE:1.0': { threadTs: '1.0', sessions: { claude: { sessionId: 'do-not-expose' } } } }, 'invalid_entry'],
    ['missing session id', { 'C_ONE:1.0': { channel: 'C_ONE', threadTs: '1.0', sessions: { claude: {} } } }, 'invalid_entry'],
  ])('rejects %s with a fixed error that does not expose stored values', (_name, input, code) => {
    let error;
    try { validateCurrentThreadStore(input); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ThreadStoreSchemaError);
    expect(error.code).toBe(code);
    expect(error.message).toBe('Thread store validation failed');
    expect(error.message).not.toContain('do-not-expose');
  });
});
