import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function fixture({ loaded = [], failBootout = [], failPrint = [] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launchd-install-test-')));
  const repo = path.join(root, 'repo');
  const launchd = path.join(repo, 'deploy', 'mac', 'launchd');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const state = path.join(root, 'state');
  fs.mkdirSync(launchd, { recursive: true });
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  fs.mkdirSync(bin);
  fs.mkdirSync(state);

  fs.copyFileSync(path.join(repoRoot, 'deploy/mac/launchd/install.sh'), path.join(launchd, 'install.sh'));
  const generator = path.join(repo, 'deploy/mac/generate-launchd.mjs');
  fs.copyFileSync(path.join(repoRoot, 'deploy/mac/generate-launchd.mjs'), generator);
  const generated = spawnSync(process.execPath, [generator], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  expect(generated.status, generated.stderr).toBe(0);
  fs.writeFileSync(path.join(state, 'loaded'), loaded.join('\n') + (loaded.length ? '\n' : ''));
  fs.writeFileSync(path.join(state, 'fail-bootout'), failBootout.join('\n') + (failBootout.length ? '\n' : ''));
  fs.writeFileSync(path.join(state, 'fail-print'), failPrint.join('\n') + (failPrint.length ? '\n' : ''));
  fs.writeFileSync(path.join(bin, 'launchctl'), `#!/bin/bash
set -u
state='${state}'
echo "$@" >> "$state/log"
has_label() { grep -qx "$1" "$state/loaded"; }
case "\${1:-}" in
  print)
    label="\${2##*/}"
    grep -qx "$label" "$state/fail-print" && { echo 'launchctl probe failed' >&2; exit 1; }
    has_label "$label" && exit 0
    echo 'Could not find service' >&2
    exit 1
    ;;
  bootout)
    label="\${2##*/}"
    grep -qx "$label" "$state/fail-bootout" && { echo 'bootout failed' >&2; exit 1; }
    grep -vx "$label" "$state/loaded" > "$state/loaded.next" || true
    mv "$state/loaded.next" "$state/loaded"
    exit 0
    ;;
  bootstrap)
    plist="$3"
    label="$(basename "$plist" .plist)"
    echo "$label" >> "$state/loaded"
    exit 0
    ;;
  list)
    if [ -n "\${2:-}" ]; then
      has_label "$2" && exit 0
      exit 1
    fi
    while IFS= read -r label; do
      [ -n "$label" ] && printf -- '-\\t0\\t%s\\n' "$label"
    done < "$state/loaded"
    exit 0
    ;;
  remove)
    exit 0
    ;;
esac
exit 2
`);
  fs.chmodSync(path.join(bin, 'launchctl'), 0o755);
  return { root, repo, launchd, home, bin, state };
}

function runInstall(fx) {
  return spawnSync('bash', [path.join(fx.launchd, 'install.sh')], {
    env: { ...process.env, HOME: fx.home, PATH: `${fx.bin}:/usr/bin:/bin` },
    encoding: 'utf8',
  });
}

function linkRetired(fx, name = 'local.cc-slack-bridge-scheduler') {
  const target = path.join(fx.launchd, `${name}.plist`);
  const link = path.join(fx.home, 'Library', 'LaunchAgents', `${name}.plist`);
  fs.symlinkSync(target, link);
  return link;
}

function linkExists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function mockLog(fx) {
  return fs.existsSync(path.join(fx.state, 'log')) ? fs.readFileSync(path.join(fx.state, 'log'), 'utf8') : '';
}

describe('deploy/mac/launchd/install.sh retired job cleanup', () => {
  it('bootout失敗ではsymlinkを残し、listener/keeperのbootstrapへ進まない', () => {
    const name = 'local.cc-slack-bridge-scheduler';
    const fx = fixture({ loaded: [name], failBootout: [name] });
    const link = linkRetired(fx, name);

    const result = runInstall(fx);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('FAILED to stop retired job');
    expect(linkExists(link)).toBe(true);
    expect(mockLog(fx)).not.toContain('bootstrap');
  });

  it('未登録の旧symlinkは削除し、登録済みの旧jobはbootout成功後にだけ削除する', () => {
    const loadedName = 'local.cc-slack-bridge-viewer';
    const fx = fixture({ loaded: [loadedName] });
    const unloadedLink = linkRetired(fx, 'local.cc-slack-bridge-scheduler');
    const loadedLink = linkRetired(fx, loadedName);

    const result = runInstall(fx);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('All jobs loaded');
    expect(linkExists(unloadedLink)).toBe(false);
    expect(linkExists(loadedLink)).toBe(false);
    expect(mockLog(fx)).toContain(`bootout gui/`);
    expect(mockLog(fx).match(/bootstrap/g)).toHaveLength(2);
  });

  it('登録確認自体が失敗したときもsymlinkを消さず停止する', () => {
    const name = 'local.cc-slack-bridge-viewer';
    const fx = fixture({ failPrint: [name] });
    const link = linkRetired(fx, name);

    const result = runInstall(fx);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('FAILED to inspect retired job');
    expect(linkExists(link)).toBe(true);
    expect(mockLog(fx)).not.toContain('bootstrap');
  });
});
