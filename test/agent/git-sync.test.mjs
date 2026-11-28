import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pullUpstream, pushAheadCommits } from '../../lib/agent/workspace/git-sync.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'git-sync-'));
  const origin = join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  const clone = (name) => {
    const dir = join(root, name);
    git(root, 'clone', '-q', origin, dir);
    git(dir, 'config', 'user.email', 'bot@example.com');
    git(dir, 'config', 'user.name', 'bot');
    return dir;
  };
  const seed = clone('seed');
  writeFileSync(join(seed, 'a.md'), 'a\n');
  git(seed, 'add', 'a.md');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', 'origin', 'main');
  return { root, origin, clone };
}

function commit(dir, file) {
  writeFileSync(join(dir, file), `${file}\n`);
  git(dir, 'add', file);
  git(dir, 'commit', '-q', '-m', file);
}

describe('git sync done by the parent process', () => {
  it('pushes commits the agent made but could not send', async () => {
    const { origin, clone } = setup();
    const work = clone('work');
    commit(work, 'b.md');

    const result = await pushAheadCommits(work);

    expect(result).toEqual({ pushed: 1 });
    expect(git(origin, 'log', '--format=%s', '-1', 'main')).toBe('b.md');
  });

  it('rebases onto commits pushed elsewhere before pushing', async () => {
    const { origin, clone } = setup();
    const work = clone('work');
    const other = clone('other');
    commit(other, 'c.md');
    git(other, 'push', '-q', 'origin', 'main');
    commit(work, 'b.md');

    await pushAheadCommits(work);

    expect(git(origin, 'log', '--format=%s', 'main').split('\n')).toEqual(['b.md', 'c.md', 'seed']);
  });

  it('keeps uncommitted edits of other sessions when pulling', async () => {
    const { clone } = setup();
    const work = clone('work');
    const other = clone('other');
    commit(other, 'c.md');
    git(other, 'push', '-q', 'origin', 'main');
    writeFileSync(join(work, 'a.md'), 'edited by another session\n');

    await pullUpstream(work);

    expect(git(work, 'log', '--format=%s', '-1')).toBe('c.md');
    expect(git(work, 'status', '--short')).toBe('M a.md');
  });

  it('does nothing outside a git repository or without an upstream', async () => {
    const plain = mkdtempSync(join(tmpdir(), 'git-sync-plain-'));
    expect(await pushAheadCommits(plain)).toEqual({ skipped: 'no upstream' });

    git(plain, 'init', '-q', '-b', 'main');
    expect(await pushAheadCommits(plain)).toEqual({ skipped: 'no upstream' });
  });

  it('refuses to run git when the agent redirected the git directory', async () => {
    const { root, clone } = setup();
    const gitfile = clone('gitfile');
    renameSync(join(gitfile, '.git'), join(root, 'moved-gitdir'));
    writeFileSync(join(gitfile, '.git'), `gitdir: ${join(root, 'moved-gitdir')}\n`);
    await expect(pushAheadCommits(gitfile)).rejects.toThrow('.git is not a plain directory');

    const linked = clone('linked');
    renameSync(join(linked, '.git'), join(root, 'linked-gitdir'));
    symlinkSync(join(root, 'linked-gitdir'), join(linked, '.git'));
    await expect(pullUpstream(linked)).rejects.toThrow('.git is not a plain directory');

    const common = clone('common');
    writeFileSync(join(common, '.git', 'commondir'), join(root, 'origin.git'));
    await expect(pushAheadCommits(common)).rejects.toThrow('.git/commondir is present');
  });

  it('does not run hooks the agent could have placed', async () => {
    const { root, clone } = setup();
    const work = clone('work');
    const marker = join(root, 'hook-ran');
    writeFileSync(join(work, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    commit(work, 'b.md');

    await pushAheadCommits(work);

    expect(existsSync(marker)).toBe(false);
  });

  it('reports nothing to push when the branch is up to date', async () => {
    const { clone } = setup();
    expect(await pushAheadCommits(clone('work'))).toEqual({ pushed: 0 });
  });
});
