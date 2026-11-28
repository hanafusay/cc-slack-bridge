/**
 * process-manager.mjs — listener の単一起動を、この checkout の実行インスタンス単位で守る。
 *
 * 以前は `pgrep -f "node.*listener.mjs"` で同名ファイルを持つプロセスまで停止し、
 * 古いプロセスの終了処理が新しい PID ファイルを消せた。ここでは
 *   1. 既存 PID ファイルが指すプロセスがこの checkout の listener だと確認できた場合だけ停止し、
 *   2. token 入りのインスタンスロックを所有したプロセスだけが接続へ進み、
 *   3. 所有者だけが自分のロックと PID ファイルを解放する。
 */

import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { basename, isAbsolute, join, resolve } from 'path';
import { resolveDataDir, resolveDataFile, resolveRepoRoot } from '../config/runtime-paths.mjs';
import { acquireFileLockSync, FileLockTimeoutError } from '../shared/file-lock.mjs';

const PROJECT_ROOT = resolveRepoRoot();
const PID_FILE = resolveDataFile('listener.pid');
const INSTANCE_LOCK_FILE = resolveDataFile('listener.instance.lock');
const LEGACY_STOP_TIMEOUT_MS = 5_000;

function sleepSync(ms) {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function commandLineOf(pid) {
  try {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

export function listenerEntryPaths({ repoRoot = PROJECT_ROOT } = {}) {
  return [
    join(repoRoot, 'listener.mjs'),
    join(repoRoot, 'bin', 'listener.mjs'),
  ];
}

function splitCommandLine(commandLine) {
  const args = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const char of commandLine) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        args.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (escaped) current += '\\';
  if (current) args.push(current);
  return args;
}

function isNodeExecutable(executable) {
  return ['node', 'nodejs', 'node.exe'].includes(basename(executable || '').toLowerCase());
}

const NODE_OPTIONS_WITH_VALUES = new Set([
  '-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader',
  '--experimental-loader', '--input-type', '--env-file', '--env-file-if-exists',
  '--watch-path', '--test-reporter', '--test-reporter-destination',
  '--diagnostic-dir', '--heap-prof-dir', '--cpu-prof-dir', '--redirect-warnings',
]);

function nodeInvocation(argv) {
  return isNodeExecutable(argv[0]) ? argv : null;
}

function nodeScriptArgument(argv) {
  const invocation = nodeInvocation(argv);
  if (!invocation) return null;
  let evalUsed = false;
  for (let index = 1; index < invocation.length; index += 1) {
    const arg = invocation[index];
    if (arg === '--') return evalUsed ? null : invocation[index + 1] || null;
    if (!arg.startsWith('-')) return evalUsed ? null : arg;
    if (arg.includes('=')) {
      if (arg.startsWith('--eval=') || arg.startsWith('--print=')) evalUsed = true;
      continue;
    }
    if (NODE_OPTIONS_WITH_VALUES.has(arg)) {
      if (['-e', '--eval', '-p', '--print'].includes(arg)) evalUsed = true;
      index += 1;
      continue;
    }
    if (!arg.startsWith('--inspect') && arg !== '--enable-source-maps' && arg !== '--experimental-import-meta-resolve') return null;
  }
  return null;
}

function processCwdOf(pid) {
  try {
    const output = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output.split('\n').find((line) => line.startsWith('n/'))?.slice(1) || null;
  } catch {
    return null;
  }
}

function canonicalPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isOwnedListenerProcess(pid, {
  repoRoot = PROJECT_ROOT,
  commandLine = commandLineOf(pid),
  processCwd,
} = {}) {
  if (!processIsAlive(pid) || !commandLine) return false;
  const script = nodeScriptArgument(splitCommandLine(commandLine));
  if (!script) return false;
  const cwd = processCwd !== undefined ? processCwd : processCwdOf(pid);
  const scriptPath = isAbsolute(script) ? script : cwd ? join(cwd, script) : null;
  if (!scriptPath) return false;
  const canonicalScript = canonicalPath(scriptPath);
  return listenerEntryPaths({ repoRoot }).some((entry) => canonicalScript === canonicalPath(entry));
}


function pidFromFileContents(raw) {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  try {
    const pid = JSON.parse(trimmed)?.pid;
    return Number.isSafeInteger(pid) ? pid : null;
  } catch {
    return null;
  }
}

function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (processIsAlive(pid) && Date.now() < deadline) sleepSync(50);
  return !processIsAlive(pid);
}

function stopLegacyPidFileProcess({ pidFile, repoRoot, logger }) {
  if (!existsSync(pidFile)) return;
  const oldPid = pidFromFileContents(readFileSync(pidFile, 'utf8'));
  if (!oldPid || oldPid === process.pid || !processIsAlive(oldPid)) return;
  if (!isOwnedListenerProcess(oldPid, { repoRoot })) {
    logger?.warn('Ignoring PID file because the process is not this repository listener', { pid: oldPid });
    return;
  }
  try {
    process.kill(oldPid, 'SIGTERM');
    logger?.info('Stopped previous listener for this repository', { pid: oldPid });
  } catch {
    return;
  }
  if (!waitForExit(oldPid, LEGACY_STOP_TIMEOUT_MS)) {
    throw new Error(`Previous listener did not stop: ${oldPid}`);
  }
}

function writeOwnedPidFile(pidFile) {
  writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
}

function removeOwnedPidFile(pidFile) {
  try {
    if (pidFromFileContents(readFileSync(pidFile, 'utf8')) === process.pid) unlinkSync(pidFile);
  } catch {}
}

export function ensureSingleInstance(logger, {
  pidFile = PID_FILE,
  lockFile = INSTANCE_LOCK_FILE,
  repoRoot = PROJECT_ROOT,
  dataDir = resolveDataDir(),
} = {}) {
  mkdirSync(dataDir, { recursive: true });
  stopLegacyPidFileProcess({ pidFile, repoRoot, logger });

  let lock;
  try {
    // listener は長寿命なので heartbeat は不要。lock の pid が生きている限り後発は起動しない。
    // pid が死んでいれば file-lock の stale 回収が残ファイルを外す。
    lock = acquireFileLockSync(lockFile, { timeoutMs: 100, retryMs: 25, staleMs: 1_000 });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) {
      throw new Error('Another listener instance for this repository is already running');
    }
    throw error;
  }

  writeOwnedPidFile(pidFile);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    removeOwnedPidFile(pidFile);
    lock.release();
  };
  process.once('exit', cleanup);
  process.once('SIGTERM', () => { cleanup(); process.exit(0); });
  process.once('SIGINT', () => { cleanup(); process.exit(0); });
  return { pidFile, lockFile, release: cleanup };
}

export { PID_FILE, INSTANCE_LOCK_FILE };
