import { describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  buildListenerKickstartArgs,
  buildRestartNotifierArgs,
  nextEngine,
  spawnRestartNotifier,
  switchDefaultEngine,
} from '../../lib/runtime/engine-switcher.mjs';

describe('nextEngine', () => {
  it('claude と codex を反転する', () => {
    expect(nextEngine('claude')).toBe('codex');
    expect(nextEngine('codex')).toBe('claude');
  });
});

describe('buildListenerKickstartArgs', () => {
  it('listener を再起動する launchctl 引数を組み立てる', () => {
    expect(buildListenerKickstartArgs({ uid: '501' }))
      .toEqual(['kickstart', '-k', 'gui/501/local.cc-slack-bridge-listener']);
  });
});

describe('switchDefaultEngine', () => {
  it('CC_SLACK_BRIDGE_CONFIG_PATH で選んだruntime設定だけを切り替える', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-switcher-runtime-path-test-'));
    const configPath = path.join(tmp, 'runtime-config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      defaults: { engine: 'claude' },
      skills: {},
    }, null, 2));

    const result = await switchDefaultEngine({
      env: { CC_SLACK_BRIDGE_CONFIG_PATH: configPath },
      restart: false,
    });

    expect(result).toEqual({ previousEngine: 'claude', nextEngine: 'codex' });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8')).defaults.engine).toBe('codex');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('schedule-config.json の defaults.engine を現在値から反転し listener を再起動する', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-switcher-test-'));
    const configPath = path.join(tmp, 'schedule-config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      defaults: { engine: 'claude', codexModel: 'gpt-5.4-mini' },
      skills: {},
    }, null, 2));
    const runProcess = vi.fn().mockResolvedValue('');

    const result = await switchDefaultEngine({
      configPath,
      uid: '501',
      platform: 'macos',
      runProcess,
    });

    expect(result).toEqual({ previousEngine: 'claude', nextEngine: 'codex' });
    expect(JSON.parse(fs.readFileSync(configPath, 'utf-8')).defaults.engine).toBe('codex');
    expect(runProcess).toHaveBeenCalledWith('/bin/launchctl', [
      'kickstart',
      '-k',
      'gui/501/local.cc-slack-bridge-listener',
    ]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });


});

describe('buildRestartNotifierArgs', () => {
  it('再起動完了通知 helper に payload を渡す', () => {
    const payload = { channel: 'C1', user: 'U1', threadTs: 'T1', previousEngine: 'codex', nextEngine: 'claude' };
    const args = buildRestartNotifierArgs(payload);

    expect(args[0]).toMatch(/scripts\/restart-listener-and-notify\.mjs$/);
    expect(JSON.parse(args[1])).toEqual(payload);
  });
});

describe('spawnRestartNotifier', () => {
  it('detached helper を起動して unref する', () => {
    const unref = vi.fn();
    const spawnFn = vi.fn(() => ({ unref }));
    const payload = { channel: 'C1', user: 'U1', threadTs: 'T1', previousEngine: 'codex', nextEngine: 'claude' };

    spawnRestartNotifier(payload, { platform: 'macos', nodePath: '/node', spawnFn });

    expect(spawnFn.mock.calls[0][0]).toBe('/node');
    expect(spawnFn.mock.calls[0][1][0]).toMatch(/restart-listener-and-notify\.mjs$/);
    expect(spawnFn.mock.calls[0][2]).toMatchObject({ detached: true, stdio: 'ignore' });
    expect(unref).toHaveBeenCalled();
  });




});
