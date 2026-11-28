import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL('../../scripts/workspace-doctor.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('../fixtures/shared-workspace', import.meta.url));
const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('workspace-doctor CLI', () => {
  it('returns machine-readable fixed checks for a valid workspace', async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      script,
      '--workspace-id', 'shared-fixture',
      '--cwd', fixture,
      '--platform', 'macos',
      '--json',
    ]);

    const result = JSON.parse(stdout);
    expect(result.ok).toBe(true);
    expect(result.checks.every(({ status }) => status === 'pass')).toBe(true);
    expect(stderr).toBe('');
    expect(stdout).not.toContain(fixture);
    expect(stdout).not.toContain('SHARED-CONTEXT-PROBE-ALPHA');
  });

  it('fails with a concrete fixed action and never prints the inspected path', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-doctor-cli-'));
    temporaryDirectories.push(root);

    let error;
    try {
      await execFileAsync(process.execPath, [
        script,
        '--workspace-id', 'missing-layout',
        '--cwd', root,
        '--platform', 'macos',
      ]);
    } catch (caught) {
      error = caught;
    }

    expect(error.code).toBe(1);
    expect(error.stdout).toContain('FAIL shared_instructions agents_md_missing');
    expect(error.stdout).toContain('ACTION create_AGENTS_md');
    expect(error.stdout).not.toContain(root);
    expect(error.stderr).toBe('');
  });

  it('rejects incomplete or unknown arguments with one fixed usage message', async () => {
    let error;
    try {
      await execFileAsync(process.execPath, [script, '--cwd', fixture, '--unknown']);
    } catch (caught) {
      error = caught;
    }

    expect(error.code).toBe(2);
    expect(error.stderr.trim()).toBe(
      'Usage: workspace-doctor.mjs --workspace-id ID --cwd ABSOLUTE_PATH --platform macos [--json]',
    );
    expect(error.stderr).not.toContain(fixture);
  });
});
