#!/usr/bin/env node

import { inspectWorkspace } from '../lib/runtime/workspace-doctor.mjs';

const USAGE = 'Usage: workspace-doctor.mjs --workspace-id ID --cwd ABSOLUTE_PATH --platform macos [--json]';

const ACTIONS = {
  workspace_id_invalid: 'use_safe_workspace_id',
  platform_unsupported: 'select_macos',
  workspace_root_invalid: 'create_workspace_directory',
  workspace_root_unsafe: 'fix_workspace_owner_permissions_and_links',
  agents_md_missing: 'create_AGENTS_md',
  agents_md_unsafe: 'replace_AGENTS_md_with_safe_file',
  claude_md_missing: 'create_CLAUDE_md_with_AGENTS_import',
  claude_md_unsafe: 'replace_CLAUDE_md_with_safe_file',
  claude_agents_import_not_first: 'prepend_AGENTS_import',
  agents_skills_missing: 'create_canonical_skills_directory',
  agents_skills_unsafe: 'remove_unsafe_canonical_skill_paths',
  claude_skills_missing: 'link_or_copy_verified_skills',
  claude_skills_unsafe: 'remove_unsafe_Claude_skill_paths',
  claude_skills_wrong_target: 'link_Claude_skills_to_canonical_skills',
  claude_skills_content_differs: 'replace_Claude_skills_with_verified_copy',
  memory_path_outside_workspace: 'move_memory_inside_workspace',
  memory_path_world_writable: 'remove_world_write_from_memory',
  memory_path_wrong_type: 'replace_memory_path_with_expected_type',
  memory_path_unreadable: 'repair_or_remove_memory_path',
};

function parseArguments(args) {
  const values = {};
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--json' && !json) {
      json = true;
      continue;
    }
    const key = {
      '--workspace-id': 'workspaceId',
      '--cwd': 'cwd',
      '--platform': 'platform',
    }[argument];
    if (!key || values[key] !== undefined || index + 1 >= args.length || args[index + 1].startsWith('--')) {
      return null;
    }
    values[key] = args[index + 1];
    index += 1;
  }
  if (!values.workspaceId || !values.cwd || !values.platform) return null;
  return { ...values, json };
}

const parsed = parseArguments(process.argv.slice(2));
if (!parsed) {
  process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
} else {
  const result = inspectWorkspace(parsed);
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    for (const item of result.checks) {
      process.stdout.write(`${item.status === 'pass' ? 'PASS' : 'FAIL'} ${item.name} ${item.detailCode}\n`);
      if (item.status === 'fail') {
        process.stdout.write(`ACTION ${ACTIONS[item.detailCode] || 'review_workspace_layout'}\n`);
      }
    }
  }
  if (!result.ok) process.exitCode = 1;
}
