const LISTENER_LABEL = 'local.cc-slack-bridge-listener';

export function resolveServicePlatform({ env = process.env, nodePlatform = process.platform } = {}) {
  const configuredPlatform = env.CC_SLACK_BRIDGE_PLATFORM;
  if (configuredPlatform) {
    if (configuredPlatform === 'macos') return configuredPlatform;
    throw new Error(`unsupported platform: ${configuredPlatform}`);
  }
  if (nodePlatform === 'darwin') return 'macos';
  throw new Error(`unsupported platform: ${nodePlatform}`);
}

export function buildRestartCommand({ platform, uid = String(process.getuid()) } = {}) {
  if (platform !== 'macos') throw new Error(`unsupported platform: ${platform}`);
  return { command: '/bin/launchctl', args: ['kickstart', '-k', `gui/${uid}/${LISTENER_LABEL}`] };
}

export function buildRestartNotifierLaunchCommand({ platform, nodePath, notifierArgs } = {}) {
  if (platform !== 'macos') throw new Error(`unsupported platform: ${platform}`);
  return { command: nodePath, args: notifierArgs };
}

export async function restartListenerService({ platform = resolveServicePlatform(), uid, runProcess } = {}) {
  const { command, args } = buildRestartCommand({ platform, uid });
  return runProcess(command, args);
}
