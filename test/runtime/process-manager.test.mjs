import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { isOwnedListenerProcess } from '../../lib/runtime/process-manager.mjs';

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), 'cc-process-manager-'));
  const data = join(root, 'data');
  return { root, data, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}


function writeSleeper(path) {
  writeFileSync(path, 'setInterval(() => {}, 1000);\n');
}

function waitForProcessExit(child) {
  if (child.exitCode !== null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', resolve));
}

function terminate(child) {
  if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
  return waitForProcessExit(child);
}

function helperSource(fixture) {
  return `import { ensureSingleInstance } from '${join(process.cwd(), 'lib/runtime/process-manager.mjs')}';\n` +
    `const held = ensureSingleInstance(null, { pidFile: '${join(fixture.data, 'listener.pid')}', lockFile: '${join(fixture.data, 'listener.instance.lock')}', repoRoot: '${fixture.root}', dataDir: '${fixture.data}' });\n` +
    `console.log('ready');\nsetInterval(() => {}, 1000);\n`;
}

describe('process manager ownership', () => {
  it('does not treat a same-named process outside the checkout as owned', () => {
    expect(isOwnedListenerProcess(process.pid, {
      repoRoot: '/repo-one',
      commandLine: 'node /repo-two/bin/listener.mjs',
    })).toBe(false);
    expect(isOwnedListenerProcess(process.pid, {
      repoRoot: '/repo-one',
      commandLine: 'node bin/listener.mjs',
      processCwd: '/repo-two',
    })).toBe(false);
  });

  it('matches only an exact listener script argument owned by node', () => {
    expect(isOwnedListenerProcess(process.pid, {
      repoRoot: '/repo-one',
      commandLine: 'node /repo-one/bin/listener.mjs',
    })).toBe(true);
    expect(isOwnedListenerProcess(process.pid, {
      repoRoot: '/repo-one',
      commandLine: 'node bin/listener.mjs',
      processCwd: '/repo-one',
    })).toBe(true);
    expect(isOwnedListenerProcess(process.pid, {
      repoRoot: '/repo-one',
      commandLine: '/usr/bin/node --enable-source-maps /repo-one/listener.mjs',
    })).toBe(true);
  });

  it('does not match suffixes, later arguments, eval strings, or non-node commands', () => {
    for (const commandLine of [
      'node /repo-one/listener.mjs.backup',
      'node /repo-one/bin/listener.mjs.backup',
      'node /opt/other/server.mjs /repo-one/bin/listener.mjs',
      'node -e /repo-one/bin/listener.mjs',
      'node -e x /repo-one/bin/listener.mjs',
      'cat /repo-one/bin/listener.mjs',
      'sh -c node /repo-one/bin/listener.mjs',
      '/usr/bin/caffeinate -i echo node /repo-one/bin/listener.mjs',
      '/usr/bin/caffeinate -i /opt/homebrew/bin/node /repo-one/bin/listener.mjs',
    ]) {
      expect(isOwnedListenerProcess(process.pid, { repoRoot: '/repo-one', commandLine })).toBe(false);
    }
  });


  it('classifies real child processes by exact script path, including relative invocation', async () => {
    const fixture = makeFixture();
    const children = [];
    try {
      mkdirSync(join(fixture.root, 'bin'), { recursive: true });
      const listener = join(fixture.root, 'bin', 'listener.mjs');
      const backup = join(fixture.root, 'listener.mjs.backup');
      writeSleeper(listener);
      writeSleeper(backup);

      const absolute = spawn(process.execPath, [listener], { cwd: fixture.root });
      children.push(absolute);
      expect(isOwnedListenerProcess(absolute.pid, { repoRoot: fixture.root })).toBe(true);

      const backupProcess = spawn(process.execPath, [backup], { cwd: fixture.root });
      children.push(backupProcess);
      expect(isOwnedListenerProcess(backupProcess.pid, { repoRoot: fixture.root })).toBe(false);

      const relative = spawn(process.execPath, ['bin/listener.mjs'], { cwd: fixture.root });
      children.push(relative);
      expect(isOwnedListenerProcess(relative.pid, { repoRoot: fixture.root })).toBe(true);
    } finally {
      await Promise.all(children.map((child) => terminate(child)));
      fixture.cleanup();
    }
  });

  async function expectStopsPreviousWithPidFile(contents) {
    const fixture = makeFixture();
    let replacement;
    try {
      mkdirSync(join(fixture.root, 'bin'), { recursive: true });
      mkdirSync(fixture.data, { recursive: true });
      const listener = join(fixture.root, 'bin', 'listener.mjs');
      writeSleeper(listener);
      const previous = spawn(process.execPath, [listener], { cwd: fixture.root });
      writeFileSync(join(fixture.data, 'listener.pid'), contents(previous.pid));

      replacement = spawn(process.execPath, ['--input-type=module', '-e', helperSource(fixture)], { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => {
        replacement.stdout.once('data', resolve);
        replacement.once('exit', () => reject(new Error((replacement.stderr.read() || '').toString() || 'replacement exited')));
        setTimeout(() => reject(new Error('timed out waiting for replacement listener')), 5000);
      });
      expect(previous.exitCode !== null || previous.signalCode !== null).toBe(true);
      expect(readFileSync(join(fixture.data, 'listener.pid'), 'utf8')).toBe(String(replacement.pid));
    } finally {
      if (replacement) await terminate(replacement);
      fixture.cleanup();
    }
  }

  it('stops a previous owned listener recorded in the existing numeric pid format', async () => {
    await expectStopsPreviousWithPidFile((pid) => String(pid));
  });

  it('still reads the transitional JSON pid format without writing it back', async () => {
    await expectStopsPreviousWithPidFile((pid) => JSON.stringify({ pid, createdAt: 1 }));
  });

  it('does not stop a non-listener process even when its pid is in the pid file', async () => {
    const fixture = makeFixture();
    let replacement;
    let backupProcess;
    try {
      mkdirSync(fixture.data, { recursive: true });
      const backup = join(fixture.root, 'listener.mjs.backup');
      writeSleeper(backup);
      backupProcess = spawn(process.execPath, [backup], { cwd: fixture.root });
      writeFileSync(join(fixture.data, 'listener.pid'), String(backupProcess.pid));

      replacement = spawn(process.execPath, ['--input-type=module', '-e', helperSource(fixture)], { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => {
        replacement.stdout.once('data', resolve);
        replacement.once('exit', () => reject(new Error((replacement.stderr.read() || '').toString() || 'replacement exited')));
        setTimeout(() => reject(new Error('timed out waiting for replacement listener')), 5000);
      });
      expect(backupProcess.exitCode).toBe(null);
      expect(backupProcess.signalCode).toBe(null);
    } finally {
      if (replacement) await terminate(replacement);
      if (backupProcess) await terminate(backupProcess);
      fixture.cleanup();
    }
  });

  it('lets only one instance hold the lock and releases it at process exit', async () => {
    const fixture = makeFixture();
    try {
      const source = helperSource(fixture);
      const first = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => {
        first.stdout.once('data', resolve);
        first.once('exit', () => reject(new Error('first exited before lock acquisition')));
        setTimeout(() => reject(new Error('timed out waiting for first listener')), 3000);
      });

      const second = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 5000 });
      expect(second.status).not.toBe(0);
      expect(second.stderr + second.stdout).toContain('already running');

      first.kill('SIGTERM');
      await new Promise((resolve) => first.once('exit', resolve));
      expect(existsSync(join(fixture.data, 'listener.instance.lock'))).toBe(false);
      expect(existsSync(join(fixture.data, 'listener.pid'))).toBe(false);

      const third = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'pipe'] });
      await new Promise((resolve, reject) => {
        third.stdout.once('data', resolve);
        setTimeout(() => reject(new Error('third did not acquire lock')), 3000);
      });
      expect(readFileSync(join(fixture.data, 'listener.pid'), 'utf8')).toBe(String(third.pid));
      third.kill('SIGTERM');
      await new Promise((resolve) => third.once('exit', resolve));
    } finally {
      fixture.cleanup();
    }
  });
});
