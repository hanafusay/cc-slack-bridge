import { describe, expect, it, vi } from 'vitest';
import { buildRestartCommand, resolveServicePlatform, restartListenerService } from '../../lib/runtime/service-manager.mjs';

describe('service-manager macOS runtime', () => {


  it('listenerをlaunchctlで再起動する', async () => {
    expect(buildRestartCommand({ platform: 'macos', uid: '501' })).toEqual({
      command: '/bin/launchctl', args: ['kickstart', '-k', 'gui/501/local.cc-slack-bridge-listener'],
    });
    const runProcess = vi.fn().mockResolvedValue('restarted\n');
    await expect(restartListenerService({ platform: 'macos', uid: '501', runProcess })).resolves.toBe('restarted\n');
    expect(runProcess).toHaveBeenCalledWith('/bin/launchctl', ['kickstart', '-k', 'gui/501/local.cc-slack-bridge-listener']);
  });
});
