import {
  chmodSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectWorkspace } from '../../lib/runtime/workspace-doctor.mjs';

const fixtureRoot = fileURLToPath(new URL('../fixtures/shared-workspace', import.meta.url));
const temporaryDirectories = [];

function tempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-doctor-'));
  temporaryDirectories.push(root);
  cpSync(fixtureRoot, root, { recursive: true, dereference: false });
  // Node's cpSync resolves a copied relative symlink to the source tree on
  // some platforms. Recreate the fixture's intended workspace-local link.
  rmSync(join(root, '.claude', 'skills'));
  symlinkSync('../.agents/skills', join(root, '.claude', 'skills'));
  return root;
}

function snapshotTree(root) {
  const result = [];
  const visit = (path, relative = '.') => {
    const stat = lstatSync(path);
    result.push(`${relative}:${stat.mode & 0o777}:${stat.isSymbolicLink() ? 'link' : stat.isDirectory() ? 'dir' : 'file'}`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name), join(relative, name));
    } else if (stat.isFile()) {
      result.push(readFileSync(path, 'utf8'));
    }
  };
  visit(root);
  return result;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('inspectWorkspace', () => {
  it('accepts the shared AGENTS, Claude import, canonical skills and optional memory layout', () => {
    const before = snapshotTree(fixtureRoot);
    const result = inspectWorkspace({
      workspaceId: 'shared-fixture', cwd: fixtureRoot, platform: 'macos',
    });

    expect(result.ok).toBe(true);
    expect(result.checks).toEqual(expect.arrayContaining([
      { name: 'workspace_root', status: 'pass', detailCode: 'workspace_root_valid' },
      { name: 'shared_instructions', status: 'pass', detailCode: 'agents_md_valid' },
      { name: 'claude_import', status: 'pass', detailCode: 'claude_imports_agents_first' },
      { name: 'canonical_skills', status: 'pass', detailCode: 'agents_skills_valid' },
      { name: 'claude_skills', status: 'pass', detailCode: 'claude_skills_same_target' },
      { name: 'shared_memory', status: 'pass', detailCode: 'shared_memory_valid' },
    ]));
    expect(snapshotTree(fixtureRoot)).toEqual(before);
  });

  it('accepts CLAUDE.md as a safe workspace-local symlink to AGENTS.md', () => {
    const root = tempWorkspace();
    rmSync(join(root, 'CLAUDE.md'));
    symlinkSync('AGENTS.md', join(root, 'CLAUDE.md'));

    const result = inspectWorkspace({ workspaceId: 'linked-instructions', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(true);
    expect(result.checks).toContainEqual({
      name: 'claude_import', status: 'pass', detailCode: 'claude_symlink_same_target',
    });
  });

  it('accepts a verified identical .claude/skills directory when symlinks are unavailable', () => {
    const root = tempWorkspace();
    rmSync(join(root, '.claude', 'skills'));
    cpSync(join(root, '.agents', 'skills'), join(root, '.claude', 'skills'), { recursive: true });

    const result = inspectWorkspace({ workspaceId: 'copied-skills', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(true);
    expect(result.checks).toContainEqual({
      name: 'claude_skills', status: 'pass', detailCode: 'claude_skills_content_identical',
    });
  });

  it('accepts a safe skill symlink inside the workspace and inspects its target contents', () => {
    const root = tempWorkspace();
    symlinkSync('context-probe', join(root, '.agents', 'skills', 'context-probe-alias'));

    const result = inspectWorkspace({ workspaceId: 'linked-skill', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(true);
    expect(result.checks).toContainEqual({
      name: 'canonical_skills', status: 'pass', detailCode: 'agents_skills_valid',
    });
  });

  it('treats an in-workspace .venv as generated skill runtime while keeping its root safe', () => {
    const root = tempWorkspace();
    const runtime = join(root, '.agents', 'skills', 'context-probe', '.venv');
    const runtimeBin = join(runtime, 'bin');
    mkdirSync(runtimeBin, { recursive: true });
    symlinkSync('/usr/bin/python3', join(runtimeBin, 'python3'));

    const result = inspectWorkspace({ workspaceId: 'generated-runtime', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(true);
    expect(result.checks).toContainEqual({
      name: 'canonical_skills', status: 'pass', detailCode: 'agents_skills_valid',
    });
  });

  it('rejects a generated skill runtime directory that is itself an outside symlink', () => {
    const root = tempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), 'workspace-runtime-outside-'));
    temporaryDirectories.push(outside);
    symlinkSync(outside, join(root, '.agents', 'skills', 'context-probe', '.venv'));

    const result = inspectWorkspace({ workspaceId: 'outside-runtime', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'canonical_skills', status: 'fail', detailCode: 'agents_skills_unsafe',
    });
  });

  it('rejects a cycle formed by skill symlinks inside the workspace', () => {
    const root = tempWorkspace();
    symlinkSync('..', join(root, '.agents', 'skills', 'cycle'));

    const result = inspectWorkspace({ workspaceId: 'skill-cycle', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'canonical_skills', status: 'fail', detailCode: 'agents_skills_unsafe',
    });
  });

  it('rejects a copied skill tree whose contents diverge', () => {
    const root = tempWorkspace();
    rmSync(join(root, '.claude', 'skills'));
    cpSync(join(root, '.agents', 'skills'), join(root, '.claude', 'skills'), { recursive: true });
    writeFileSync(join(root, '.claude', 'skills', 'context-probe', 'SKILL.md'), 'diverged');

    const result = inspectWorkspace({ workspaceId: 'diverged-skills', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'claude_skills', status: 'fail', detailCode: 'claude_skills_content_differs',
    });
  });

  it('rejects a canonical skill tree that links outside the workspace', () => {
    const root = tempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), 'workspace-skill-outside-'));
    temporaryDirectories.push(outside);
    const outsideSkill = join(outside, 'SKILL.md');
    writeFileSync(outsideSkill, 'outside skill contents');
    symlinkSync(outsideSkill, join(root, '.agents', 'skills', 'outside-skill'));

    const result = inspectWorkspace({ workspaceId: 'unsafe-skills', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'canonical_skills', status: 'fail', detailCode: 'agents_skills_unsafe',
    });
    expect(JSON.stringify(result)).not.toContain(outside);
    expect(JSON.stringify(result)).not.toContain('outside skill contents');
  });

  it('rejects a canonical skill tree that links to a non-skill file elsewhere in the workspace', () => {
    const root = tempWorkspace();
    symlinkSync(join('..', '..', 'MEMORY.md'), join(root, '.agents', 'skills', 'memory-as-skill'));

    const result = inspectWorkspace({ workspaceId: 'escaped-skill-tree', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'canonical_skills', status: 'fail', detailCode: 'agents_skills_unsafe',
    });
    expect(JSON.stringify(result)).not.toContain('Shared memory fixture');
  });

  it.each([
    ['MEMORY.md', 'file'],
    ['memory', 'directory'],
  ])('rejects optional %s when it is a symlink outside the workspace', (name, kind) => {
    const root = tempWorkspace();
    const outside = mkdtempSync(join(tmpdir(), 'workspace-doctor-outside-'));
    temporaryDirectories.push(outside);
    const target = kind === 'file' ? join(outside, 'outside.md') : join(outside, 'outside-memory');
    if (kind === 'file') writeFileSync(target, 'do-not-expose-this-memory-body');
    else mkdirSync(target);
    const path = join(root, name);
    rmSync(path, { recursive: true, force: true });
    symlinkSync(target, path);

    const result = inspectWorkspace({ workspaceId: 'outside-memory', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'shared_memory', status: 'fail', detailCode: 'memory_path_outside_workspace',
    });
    expect(JSON.stringify(result)).not.toContain('do-not-expose-this-memory-body');
    expect(JSON.stringify(result)).not.toContain(outside);
  });

  it('rejects a world-writable memory path', () => {
    const root = tempWorkspace();
    const memory = join(root, 'memory');
    mkdirSync(memory);
    chmodSync(memory, 0o777);

    const result = inspectWorkspace({ workspaceId: 'open-memory', cwd: root, platform: 'macos' });

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'shared_memory', status: 'fail', detailCode: 'memory_path_world_writable',
    });
  });

  it('returns fixed actionable codes without file contents, tokens, paths or session IDs', () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-doctor-secret-'));
    temporaryDirectories.push(root);
    writeFileSync(join(root, 'CLAUDE.md'), 'xoxb-do-not-output\n019ffc42-d1f2-7ea1-aafb-59ec9e371794\n');

    const result = inspectWorkspace({ workspaceId: 'safe-output', cwd: root, platform: 'macos' });
    const serialized = JSON.stringify(result);

    expect(result.ok).toBe(false);
    expect(result.checks).toContainEqual({
      name: 'shared_instructions', status: 'fail', detailCode: 'agents_md_missing',
    });
    expect(serialized).not.toContain('xoxb-do-not-output');
    expect(serialized).not.toContain('019ffc42');
    expect(serialized).not.toContain(root);
  });

  it('rejects invalid workspace identity and unsupported platform without inspecting contents', () => {
    const invalidId = inspectWorkspace({ workspaceId: '../escape', cwd: fixtureRoot, platform: 'macos' });
    const invalidPlatform = inspectWorkspace({ workspaceId: 'fixture', cwd: fixtureRoot, platform: 'windows' });

    expect(invalidId).toEqual({
      ok: false,
      checks: [{ name: 'workspace_identity', status: 'fail', detailCode: 'workspace_id_invalid' }],
    });
    expect(invalidPlatform).toEqual({
      ok: false,
      checks: [{ name: 'platform', status: 'fail', detailCode: 'platform_unsupported' }],
    });
  });
});
