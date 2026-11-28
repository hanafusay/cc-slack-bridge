import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadReplyHandler } from '../../../lib/bridge/integrations/local-replies.mjs';

const directories = [];
afterEach(() => directories.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
function fixture(source) {
  const directory = mkdtempSync(join(tmpdir(), 'local-replies-'));
  directories.push(directory);
  const file = join(directory, 'reply-handler.mjs');
  if (source !== undefined) writeFileSync(file, source);
  return file;
}

describe('optional local reply handler', () => {
  it('starts without a local integration', async () => {
    expect(await loadReplyHandler(fixture())).toBeNull();
  });
  it('loads an explicitly installed local handler', async () => {
    const handler = await loadReplyHandler(fixture(`
      export const findReply = message => message.user === 'UOWNER' ? { taskId: 'task-one' } : null;
      export const buildContext = (task, message) => task.taskId + ':' + message.ts;
      export const pendingTasks = () => [{ allowedUser: 'UOWNER', slackChannel: 'CONE', slackThreadTs: '1' }];
    `));
    expect(handler.findReply({ user: 'UOTHER' })).toBeNull();
    expect(handler.buildContext(handler.findReply({ user: 'UOWNER' }), { ts: '2' })).toBe('task-one:2');
    expect(handler.pendingTasks()[0].allowedUser).toBe('UOWNER');
  });
  it('does not silently disable a broken local handler', async () => {
    await expect(loadReplyHandler(fixture("import './missing.mjs';"))).rejects.toThrow();
    await expect(loadReplyHandler(fixture('export const findReply = () => null;'))).rejects.toThrow('buildContext');
  });
});
