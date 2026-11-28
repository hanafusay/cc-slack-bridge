export class ThreadStoreSchemaError extends Error {
  constructor(code) {
    super('Thread store migration validation failed');
    this.name = 'ThreadStoreSchemaError';
    this.code = code;
  }
}

function fail(code = 'invalid_entry') {
  throw new ThreadStoreSchemaError(code);
}

function requireId(value) {
  if (typeof value !== 'string' || !value) fail();
  return value;
}

export function makeThreadKey(channelId, threadTs) {
  return `${requireId(channelId)}:${requireId(threadTs)}`;
}

function normalizeSession(session) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) fail();
  const normalized = { sessionId: requireId(session.sessionId) };
  if (session.lastProcessedTs !== undefined) normalized.lastProcessedTs = requireId(session.lastProcessedTs);
  if (session.updatedAt !== undefined) normalized.updatedAt = requireId(session.updatedAt);
  return normalized;
}

function normalizeMigratedEntry(key, entry) {
  const channel = requireId(entry.channel);
  const threadTs = requireId(entry.threadTs);
  if (key !== makeThreadKey(channel, threadTs)) fail();
  if (!entry.sessions || typeof entry.sessions !== 'object' || Array.isArray(entry.sessions)) fail();
  const engines = Object.keys(entry.sessions);
  if (engines.some((engine) => !['claude', 'codex'].includes(engine))) fail();

  const sessions = {};
  for (const engine of ['claude', 'codex']) {
    if (entry.sessions[engine] !== undefined) sessions[engine] = normalizeSession(entry.sessions[engine]);
  }
  return {
    channel,
    threadTs,
    ...(entry.workspaceId && { workspaceId: requireId(entry.workspaceId) }),
    ...(entry.origin && { origin: requireId(entry.origin) }),
    ...(entry.createdAt && { createdAt: requireId(entry.createdAt) }),
    sessions,
  };
}

export function validateCurrentThreadStore(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('invalid_root');
  for (const [key, entry] of Object.entries(data)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail();
    normalizeMigratedEntry(key, entry);
  }
  return data;
}

export function migrateLegacyThreadStore(data, resolveWorkspaceId = () => undefined) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('invalid_root');

  const migrated = {};
  for (const [legacyKey, entry] of Object.entries(data)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail();

    if (entry.threadTs !== undefined || entry.sessions !== undefined) {
      const normalized = normalizeMigratedEntry(legacyKey, entry);
      migrated[legacyKey] = normalized;
      continue;
    }

    const channel = requireId(entry.channel);
    const threadTs = requireId(legacyKey);
    const engine = entry.engine === 'codex' ? 'codex' : 'claude';
    const session = normalizeSession({
      sessionId: entry.sessionId,
      lastProcessedTs: entry.lastProcessedTs,
      updatedAt: entry.updatedAt,
    });
    const workspaceId = entry.workspaceId !== undefined
      ? entry.workspaceId
      : resolveWorkspaceId(entry);
    const key = makeThreadKey(channel, threadTs);
    if (migrated[key]) fail();
    migrated[key] = {
      channel,
      threadTs,
      ...(workspaceId && { workspaceId: requireId(workspaceId) }),
      ...(entry.origin && { origin: requireId(entry.origin) }),
      ...(entry.createdAt && { createdAt: requireId(entry.createdAt) }),
      sessions: { [engine]: session },
    };
  }
  return migrated;
}
