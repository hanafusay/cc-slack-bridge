import {
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';

const WORKSPACE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SUPPORTED_PLATFORMS = new Set(['macos']);
const MAX_INSTRUCTION_BYTES = 1024 * 1024;
const OPAQUE_SKILL_RUNTIME_DIRECTORIES = new Set(['.venv', 'node_modules']);

function check(name, status, detailCode) {
  return { name, status, detailCode };
}

function isInside(root, candidate) {
  const path = relative(root, candidate);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}

function worldWritable(stat) {
  return (stat.mode & 0o002) !== 0;
}

function inspectPath(rootReal, path, expectedType) {
  let linkStat;
  try {
    linkStat = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false };
    return { exists: true, valid: false, reason: 'unreadable' };
  }

  let real;
  let targetStat;
  try {
    real = realpathSync(path);
    targetStat = statSync(real);
  } catch {
    return { exists: true, valid: false, reason: 'unreadable' };
  }
  if (!isInside(rootReal, real)) return { exists: true, valid: false, reason: 'outside' };
  // POSIX symlink permission bits are not an access-control boundary. macOS
  // commonly reports them as 0777 even though writes are governed by the
  // target and parent directory. Check the target, but do not reject a safe
  // symlink based on its own mode bits.
  if ((!linkStat.isSymbolicLink() && worldWritable(linkStat)) || worldWritable(targetStat)) {
    return { exists: true, valid: false, reason: 'world_writable' };
  }
  if (expectedType === 'file' && !targetStat.isFile()) {
    return { exists: true, valid: false, reason: 'wrong_type' };
  }
  if (expectedType === 'directory' && !targetStat.isDirectory()) {
    return { exists: true, valid: false, reason: 'wrong_type' };
  }
  return { exists: true, valid: true, real, linkStat, targetStat };
}

function treeManifest(rootReal, directory, { opaqueDirectoryNames = new Set() } = {}) {
  const entries = [];
  const treeRootReal = realpathSync(directory);
  const visit = (path, relativePath, ancestors = new Set()) => {
    const inspected = inspectPath(rootReal, path, 'directory');
    if (!inspected.valid) throw new Error(inspected.reason || 'invalid');
    if (ancestors.has(inspected.real)) throw new Error('cycle');
    const nextAncestors = new Set(ancestors).add(inspected.real);
    entries.push(`d:${relativePath}`);
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      const childRelative = relativePath ? join(relativePath, name) : name;
      const linkStat = lstatSync(child);
      const target = realpathSync(child);
      if (!isInside(treeRootReal, target)) throw new Error('outside');
      const targetStat = statSync(target);
      if ((!linkStat.isSymbolicLink() && worldWritable(linkStat)) || worldWritable(targetStat)) {
        throw new Error('world_writable');
      }
      if (targetStat.isDirectory()) {
        if (opaqueDirectoryNames.has(name)) {
          if (linkStat.isSymbolicLink()) throw new Error('outside');
          entries.push(`o:${childRelative}`);
          continue;
        }
        visit(child, childRelative, nextAncestors);
      } else if (targetStat.isFile()) {
        const digest = createHash('sha256').update(readFileSync(child)).digest('hex');
        entries.push(`f:${childRelative}:${digest}`);
      } else {
        throw new Error('wrong_type');
      }
    }
  };
  visit(directory, '');
  return entries;
}

function inspectMemoryTree(rootReal, path, expectedType) {
  const inspected = inspectPath(rootReal, path, expectedType);
  if (!inspected.exists) return { exists: false, valid: true };
  if (!inspected.valid) return inspected;
  if (expectedType === 'file') return inspected;
  try {
    treeManifest(rootReal, inspected.real);
    return inspected;
  } catch (error) {
    return { exists: true, valid: false, reason: error.message };
  }
}

function memoryDetailCode(reason) {
  if (reason === 'outside') return 'memory_path_outside_workspace';
  if (reason === 'world_writable') return 'memory_path_world_writable';
  if (reason === 'wrong_type') return 'memory_path_wrong_type';
  return 'memory_path_unreadable';
}

export function inspectWorkspace({ workspaceId, cwd, platform }) {
  if (!WORKSPACE_ID.test(workspaceId || '')) {
    return { ok: false, checks: [check('workspace_identity', 'fail', 'workspace_id_invalid')] };
  }
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return { ok: false, checks: [check('platform', 'fail', 'platform_unsupported')] };
  }
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return { ok: false, checks: [check('workspace_root', 'fail', 'workspace_root_invalid')] };
  }

  let rootReal;
  try {
    const rootLinkStat = lstatSync(cwd);
    rootReal = realpathSync(cwd);
    const rootStat = statSync(rootReal);
    if (rootLinkStat.isSymbolicLink() || !rootStat.isDirectory() || worldWritable(rootLinkStat) || worldWritable(rootStat)) {
      return { ok: false, checks: [check('workspace_root', 'fail', 'workspace_root_unsafe')] };
    }
  } catch {
    return { ok: false, checks: [check('workspace_root', 'fail', 'workspace_root_invalid')] };
  }

  const checks = [check('workspace_root', 'pass', 'workspace_root_valid')];

  const agents = inspectPath(rootReal, join(rootReal, 'AGENTS.md'), 'file');
  if (!agents.exists) checks.push(check('shared_instructions', 'fail', 'agents_md_missing'));
  else if (!agents.valid) checks.push(check('shared_instructions', 'fail', 'agents_md_unsafe'));
  else checks.push(check('shared_instructions', 'pass', 'agents_md_valid'));

  const claude = inspectPath(rootReal, join(rootReal, 'CLAUDE.md'), 'file');
  if (!claude.exists) {
    checks.push(check('claude_import', 'fail', 'claude_md_missing'));
  } else if (!claude.valid || claude.targetStat.size > MAX_INSTRUCTION_BYTES) {
    checks.push(check('claude_import', 'fail', 'claude_md_unsafe'));
  } else if (claude.linkStat.isSymbolicLink() && agents.valid && claude.real === agents.real) {
    checks.push(check('claude_import', 'pass', 'claude_symlink_same_target'));
  } else {
    let firstNonEmpty = '';
    try {
      firstNonEmpty = readFileSync(claude.real, 'utf8').split(/\r?\n/).find((line) => line.trim())?.trim() || '';
    } catch {}
    checks.push(firstNonEmpty === '@AGENTS.md'
      ? check('claude_import', 'pass', 'claude_imports_agents_first')
      : check('claude_import', 'fail', 'claude_agents_import_not_first'));
  }

  let canonicalSkills = inspectPath(rootReal, join(rootReal, '.agents', 'skills'), 'directory');
  let canonicalManifest;
  if (canonicalSkills.valid) {
    try {
      canonicalManifest = treeManifest(rootReal, canonicalSkills.real, {
        opaqueDirectoryNames: OPAQUE_SKILL_RUNTIME_DIRECTORIES,
      });
    } catch {
      canonicalSkills = { ...canonicalSkills, valid: false };
    }
  }
  if (!canonicalSkills.exists) checks.push(check('canonical_skills', 'fail', 'agents_skills_missing'));
  else if (!canonicalSkills.valid) checks.push(check('canonical_skills', 'fail', 'agents_skills_unsafe'));
  else checks.push(check('canonical_skills', 'pass', 'agents_skills_valid'));

  const claudeSkillsPath = join(rootReal, '.claude', 'skills');
  const claudeSkills = inspectPath(rootReal, claudeSkillsPath, 'directory');
  if (!claudeSkills.exists) {
    checks.push(check('claude_skills', 'fail', 'claude_skills_missing'));
  } else if (!claudeSkills.valid || !canonicalSkills.valid) {
    checks.push(check('claude_skills', 'fail', 'claude_skills_unsafe'));
  } else if (claudeSkills.linkStat.isSymbolicLink()) {
    checks.push(claudeSkills.real === canonicalSkills.real
      ? check('claude_skills', 'pass', 'claude_skills_same_target')
      : check('claude_skills', 'fail', 'claude_skills_wrong_target'));
  } else {
    try {
      const claudeManifest = treeManifest(rootReal, claudeSkills.real, {
        opaqueDirectoryNames: OPAQUE_SKILL_RUNTIME_DIRECTORIES,
      });
      checks.push(JSON.stringify(canonicalManifest) === JSON.stringify(claudeManifest)
        ? check('claude_skills', 'pass', 'claude_skills_content_identical')
        : check('claude_skills', 'fail', 'claude_skills_content_differs'));
    } catch {
      checks.push(check('claude_skills', 'fail', 'claude_skills_unsafe'));
    }
  }

  const memoryFile = inspectMemoryTree(rootReal, join(rootReal, 'MEMORY.md'), 'file');
  const memoryDirectory = inspectMemoryTree(rootReal, join(rootReal, 'memory'), 'directory');
  const invalidMemory = [memoryFile, memoryDirectory].find((entry) => entry.exists && !entry.valid);
  if (invalidMemory) {
    checks.push(check('shared_memory', 'fail', memoryDetailCode(invalidMemory.reason)));
  } else if (memoryFile.exists || memoryDirectory.exists) {
    checks.push(check('shared_memory', 'pass', 'shared_memory_valid'));
  } else {
    checks.push(check('shared_memory', 'pass', 'shared_memory_not_configured'));
  }

  return { ok: checks.every(({ status }) => status === 'pass'), checks };
}
