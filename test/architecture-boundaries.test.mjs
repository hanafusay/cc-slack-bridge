import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 意図: Slackとのブリッジ（lib/bridge）とエージェント実行（lib/agent）は責務が別で、
// agent 側から Slack 投稿や bridge の状態へ逆流する依存を防ぐ。依存の向きをここで固定する。
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const BRIDGE_ENTRIES = ['bin/listener.mjs'];

function areaOf(file) {
  if (file === 'lib/config/runtime-paths.mjs') return 'shared';
  const bridgeMatch = file.match(/^lib\/bridge\/(conversation|approval|slack|integrations)\//);
  if (bridgeMatch) return `bridge/${bridgeMatch[1]}`;
  const match = file.match(/^lib\/(agent|bridge|shared|config|runtime)\//);
  if (match) return match[1];
  if (/^lib\/[^/]+\.mjs$/.test(file)) return 'shared';
  if (BRIDGE_ENTRIES.includes(file)) return 'bridge/conversation';
  return null;
}

const ALLOWED = {
  shared: new Set(['shared']),
  config: new Set(['shared', 'config']),
  agent: new Set(['shared', 'config', 'agent']),
  runtime: new Set(['shared', 'config', 'agent', 'runtime', 'bridge/slack']),
  'bridge/slack': new Set(['shared', 'config', 'runtime', 'bridge/slack']),
  'bridge/approval': new Set(['shared', 'config', 'bridge/approval', 'bridge/slack']),
  'bridge/integrations': new Set(['shared', 'config', 'agent', 'runtime', 'bridge/integrations', 'bridge/slack']),
  'bridge/conversation': new Set(['shared', 'config', 'agent', 'runtime', 'bridge/conversation', 'bridge/approval', 'bridge/slack', 'bridge/integrations']),
};

function isAllowedDependency(from, to) {
  return Boolean(from && to && ALLOWED[from]?.has(to));
}

function listModules(dir) {
  return readdirSync(join(repoRoot, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(join(repoRoot, path)).isDirectory()) return listModules(path);
    return path.endsWith('.mjs') ? [path] : [];
  });
}

function importsOf(file, source = readFileSync(join(repoRoot, file), 'utf8')) {
  const staticImports = source.matchAll(/^\s*(?:import(?:\s+[^'";]+\s+from)?|export\s+[^'";]+\s+from)\s*['"](\.{1,2}\/[^'"]+\.mjs)['"]/gm);
  const dynamicImports = source.matchAll(/import\s*\(\s*['"](\.{1,2}\/[^'"]+\.mjs)['"]/g);
  return [...staticImports, ...dynamicImports]
    .map(([, spec]) => relative(repoRoot, resolve(repoRoot, dirname(file), spec)));
}

function importTargetExists(target) {
  try {
    return statSync(join(repoRoot, target)).isFile();
  } catch {
    return false;
  }
}

describe('領域の依存の向き', () => {
  const files = [...listModules('lib'), ...BRIDGE_ENTRIES];

  it('許されていない領域を読み込まない', () => {
    const violations = [];
    for (const file of files) {
      const from = areaOf(file);
      for (const target of importsOf(file)) {
        const to = areaOf(target);
        if (isAllowedDependency(from, to)) continue;
        violations.push(`${file} -> ${target}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('相対importとdynamic importの解決先が存在する', () => {
    const missing = [];
    for (const file of files) {
      for (const target of importsOf(file)) {
        if (!importTargetExists(target)) missing.push(`${file} -> ${target}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('検査の対象に各領域のファイルが含まれる', () => {
    const areas = new Set(files.map(areaOf));
    for (const area of ['shared', 'config', 'agent', 'runtime', 'bridge/conversation', 'bridge/approval', 'bridge/slack', 'bridge/integrations']) {
      expect(areas.has(area)).toBe(true);
    }
  });

  it('禁止方向と存在しないimportを検出できる', () => {
    expect(isAllowedDependency('bridge/approval', 'bridge/conversation')).toBe(false);
    expect(isAllowedDependency('bridge/conversation', 'bridge/approval')).toBe(true);
    expect(isAllowedDependency('bridge/integrations', 'bridge/conversation')).toBe(false);
    expect(importTargetExists('lib/bridge/conversation/definitely-missing.mjs')).toBe(false);
    expect(importsOf('lib/bridge/conversation/fake.mjs', "import('./definitely-missing.mjs')"))
      .toEqual(['lib/bridge/conversation/definitely-missing.mjs']);
    expect(importsOf('lib/bridge/conversation/fake.mjs', "export { x } from './definitely-missing.mjs';"))
      .toEqual(['lib/bridge/conversation/definitely-missing.mjs']);
  });
});
