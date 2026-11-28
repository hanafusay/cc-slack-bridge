import { describe, expect, it } from 'vitest';
import { runInWorkspace, isWorkspaceBusy } from '../../lib/agent/workspace/workspace-queue.mjs';

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

describe('runInWorkspace', () => {
  it('runs jobs for one workspace one at a time in arrival order', async () => {
    const gate = deferred();
    const events = [];
    const first = runInWorkspace('assistant', async () => {
      events.push('first:start');
      await gate.promise;
      events.push('first:end');
    });
    const second = runInWorkspace('assistant', async () => { events.push('second:start'); });

    await Promise.resolve();
    expect(events).toEqual(['first:start']);
    expect(isWorkspaceBusy('assistant')).toBe(true);
    gate.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
    expect(isWorkspaceBusy('assistant')).toBe(false);
  });

  it('does not make different workspaces wait for each other', async () => {
    const gate = deferred();
    const events = [];
    const first = runInWorkspace('assistant', async () => { events.push('assistant'); await gate.promise; });
    const second = runInWorkspace('travel', async () => { events.push('travel'); });
    await second;
    expect(events).toEqual(['assistant', 'travel']);
    gate.resolve();
    await first;
  });
});
