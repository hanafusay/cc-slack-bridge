import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import {
  buildRestartCommand,
  buildRestartNotifierLaunchCommand,
  resolveServicePlatform,
  restartListenerService,
} from './service-manager.mjs';
import { resolveConfigPath } from '../config/runtime-paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const RESTART_NOTIFIER_SCRIPT = path.join(PROJECT_ROOT, 'scripts', 'restart-listener-and-notify.mjs');

function runProcess(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += d.toString(); });
    p.stderr.on('data', d => { stderr += d.toString(); });
    p.on('close', code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`${cmd} exited ${code}: ${stderr}`));
    });
    p.on('error', reject);
  });
}

export function nextEngine(engine) {
  if (engine === 'claude') return 'codex';
  if (engine === 'codex') return 'claude';
  throw new Error(`unsupported engine: ${engine}`);
}

export function buildListenerKickstartArgs({ uid = String(process.getuid()) } = {}) {
  return buildRestartCommand({ platform: 'macos', uid }).args;
}

export function readDefaultEngine(configPath = resolveConfigPath({ repoRoot: PROJECT_ROOT })) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  return config.defaults?.engine || 'claude';
}

export async function switchDefaultEngine({
  env = process.env,
  configPath = resolveConfigPath({ env, repoRoot: PROJECT_ROOT }),
  uid = String(process.getuid()),
  platform = resolveServicePlatform(),
  serviceName = process.env.CC_SLACK_BRIDGE_SERVICE_NAME,
  runProcess: run = runProcess,
  restart = true,
} = {}) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  const previousEngine = config.defaults?.engine || 'claude';
  const next = nextEngine(previousEngine);

  config.defaults = { ...(config.defaults || {}), engine: next };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  if (restart) {
    await restartListener({ platform, serviceName, uid, runProcess: run });
  }
  return { previousEngine, nextEngine: next };
}

export async function restartListener({
  platform = resolveServicePlatform(),
  uid = String(process.getuid()),
  serviceName = process.env.CC_SLACK_BRIDGE_SERVICE_NAME,
  runProcess: run = runProcess,
} = {}) {
  await restartListenerService({ platform, uid, serviceName, runProcess: run });
}

export function buildRestartNotifierArgs(payload) {
  return [RESTART_NOTIFIER_SCRIPT, JSON.stringify(payload)];
}

export function spawnRestartNotifier(payload, {
  platform = resolveServicePlatform(),
  nodePath = process.execPath,
  notifierUnitName = `cc-slack-bridge-restart-notifier-${process.pid}-${Date.now()}.service`,
  spawnFn = spawn,
} = {}) {
  const { command, args } = buildRestartNotifierLaunchCommand({
    platform,
    nodePath,
    notifierArgs: buildRestartNotifierArgs(payload),
    notifierUnitName,
  });
  const child = spawnFn(command, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref?.();
  return child;
}
