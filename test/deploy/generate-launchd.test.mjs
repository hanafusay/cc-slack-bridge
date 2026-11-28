import { afterEach, it, expect } from 'vitest';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let fixtureRoot;
afterEach(() => { if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true }); });

it('generates only the listener and keeper jobs using the current home', () => {
  fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'launchd-generate-')));
  const dir = path.join(fixtureRoot, 'deploy/mac/launchd');
  fs.mkdirSync(dir, { recursive: true });
  const generator = path.join(fixtureRoot, 'deploy/mac/generate-launchd.mjs');
  fs.copyFileSync(fileURLToPath(new URL('../../deploy/mac/generate-launchd.mjs', import.meta.url)), generator);
  const home = path.join(fixtureRoot, 'test-home');
  const result = spawnSync(process.execPath, [generator], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  expect(result.status, result.stderr).toBe(0);
  const names = fs.readdirSync(dir).filter(n => n.endsWith('.plist')).sort();
  expect(names).toEqual(['keeper', 'listener'].map(s => `local.cc-slack-bridge-${s}.plist`));

  const listener = fs.readFileSync(path.join(dir, 'local.cc-slack-bridge-listener.plist'), 'utf8');
  expect(listener).toContain('bin/listener.mjs');
  expect(listener).toContain(`<string>${home}</string>`);
  expect(listener).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);

  const keeper = fs.readFileSync(path.join(dir, 'local.cc-slack-bridge-keeper.plist'), 'utf8');
  expect(keeper).toContain('deploy/mac/keeper.sh');
  expect(keeper).toContain('<key>StartInterval</key>');
});
