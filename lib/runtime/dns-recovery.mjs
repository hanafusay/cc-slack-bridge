/**
 * lib/runtime/dns-recovery.mjs — OS の名前解決が壊れているときに、能動的に直しにいく。
 *
 * lib/runtime/dns-fallback.mjs との違い: dns-fallback は Node プロセス内の dns.lookup を
 * 静かに DNS 直引きへ迂回させる受け身のパッチで、Node の外（`claude` / `codex` CLI の
 * 別プロセス）には効果が届かない。こちらは `sudo` で OS 側のリゾルバキャッシュそのものを
 * 更新するため、責務も必要な権限も dns-fallback とは別物になる。
 *
 * macOS の名前解決では、OS 経由の getaddrinfo だけが失敗し、DNSサーバーへの
 * 直接問い合わせは成功する状態が起こり得る。この状態はプロセス再起動だけでは
 * 回復しないことがあるため、検知したらOS側のリゾルバキャッシュを明示的に更新する。
 *
 * 呼び出し口は attemptDnsRecovery 1本。bin/listener.mjs の watchdog から呼ぶ。
 */

import dns from 'node:dns';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../shared/logger.mjs';
import { acquireFileLock } from '../shared/file-lock.mjs';
import { postWithRetry, notifyMacOS as defaultNotifyMacOS } from './failure-notify.mjs';
import { RETRYABLE_CODES } from './dns-fallback.mjs';
import { ADMIN_CHANNEL } from '../config/config.mjs';
import { resolveDataDir } from '../config/runtime-paths.mjs';

const DATA_DIR = resolveDataDir();

export const DEFAULT_STATE_PATH = join(DATA_DIR, 'dns-recovery-state.json');
export const DEFAULT_LOCK_PATH = join(DATA_DIR, 'dns-recovery.lock');

/**
 * プローブ先ホスト名。あえて slack.com 固定にしている理由:
 *   - docs/runbook/mac/recovery.md の既存の手動診断コマンドが同じホストを使っている
 *   - bridge の生命線そのもの（Slack に繋がらなければ何をやっても無意味）
 *   - `claude` / `codex` CLI が実際に叩く API のホスト名は、このリポジトリのコードに
 *     一切現れず、将来変わりうる（プロンプト実行はエンジン側が握っているため）
 *
 * 既知の限界: slack.com 以外の特定ホストだけが汚染されるパターンでは検知できない。
 * 必要に応じてプローブ先を配列化して拡張する。
 */
export const PROBE_HOSTNAME = 'slack.com';

/**
 * 復旧コマンドの最短実行間隔。
 *
 * 意図: 複数のエージェント実行が同時に再試行ループへ入ることがある。ロックだけでも
 * 同時実行は防げるが、間隔を空けないと「直前の試行がまだ効果を出す前にまた叩く」
 * を繰り返してしまう。
 */
export const MIN_RECOVERY_INTERVAL_MS = 10 * 60_000;

/** sudoers 未設定など人手でしか直せない失敗の再通知間隔（再通知が続かないようにするため）。 */
export const NOTIFY_MIN_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * ロック取得のタイムアウト。
 *
 * 意図: 待つと listener の復帰が遅れる。短く区切り、
 * 取れなければ「別のプロセスが今まさに復旧を試みている」とみなして待たずに諦める。
 */
const LOCK_TIMEOUT_MS = 2_000;

/**
 * 復旧コマンド本体。dscacheutil でリゾルバキャッシュを消し、mDNSResponder に
 * SIGHUP を送って再起動させる（人手で行っていた手順そのもの）。
 *
 * `sudo -n`（非対話）を必ず付ける。sudoers が未設定でもパスワード入力待ちで
 * ハングせず、即座に失敗して次のコマンドへ進める。1つ目が失敗しても2つ目は
 * 実行する（sudoers が片方だけ許可というミス設定でも、両方の結果がログに残るように）。
 *
 * exec ではなく execFile（引数を配列で渡す形）で呼ぶ。シェルを経由しないため
 * コマンド挿入の余地が無い（lib/runtime/failure-notify.mjs の notifyMacOS と同じ流儀）。
 */
export const RECOVERY_COMMANDS = [
  { step: 'flush', cmd: 'sudo', args: ['-n', '/usr/bin/dscacheutil', '-flushcache'] },
  { step: 'hup', cmd: 'sudo', args: ['-n', '/usr/bin/killall', '-HUP', 'mDNSResponder'] },
];

const execFileAsync = promisify(execFileCb);

function readState(statePath) {
  // 状態ファイルが無い・壊れている場合は「前回なし」として安全側（＝復旧を試みる側）に倒す。
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(statePath, state, logger) {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
  } catch (err) {
    logger?.error?.('dns-recovery: failed to write state file', { error: err.message });
  }
}

function buildFailureNotificationText(failedStep) {
  return [
    '🌐 OS名前解決の自動復旧に失敗しました（sudoers未設定の可能性）',
    `失敗ステップ: ${failedStep}`,
    '手動復旧: sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder',
    '恒久対応: /etc/sudoers.d/dns-recovery を確認（docs/runbook/mac/recovery.md）',
  ].join('\n');
}

/**
 * OS の名前解決（getaddrinfo）が壊れているかを判定する。
 *
 * lookupFn の既定は dns.promises.lookup。これは lib/runtime/dns-fallback.mjs のパッチ
 * （dns.lookup を差し替える）を受けない ── 実測で確認済み（test/runtime/dns-recovery.test.mjs
 * の `dns.promises.lookup !== dns.lookup` 固定テスト参照）。パッチ済みの dns.lookup を
 * 使うと ENOTFOUND のときに自動で直引きへ落ちて成功してしまい、壊れている事実を
 * 観測できなくなる。この前提が将来崩れると、この関数は常に「壊れていない」を返す
 * ようになり復旧が一切走らなくなる。
 *
 * @param {object} [args]
 * @param {string} [args.hostname] - 既定 PROBE_HOSTNAME
 * @param {(hostname: string) => Promise<*>} [args.lookupFn] - 既定 dns.promises.lookup
 * @param {(hostname: string) => Promise<*>} [args.resolve4Fn] - 既定 dns.promises.resolve4
 * @param {(hostname: string) => Promise<*>} [args.resolve6Fn] - 既定 dns.promises.resolve6
 * @returns {Promise<{ broken: boolean, reason: 'lookup-ok'|'non-retryable-error'|'network-outage'|'resolver-cache' }>}
 */
export async function verifyResolverBroken({
  hostname = PROBE_HOSTNAME,
  lookupFn = dns.promises.lookup,
  resolve4Fn = dns.promises.resolve4,
  resolve6Fn = dns.promises.resolve6,
} = {}) {
  let lookupErr;
  try {
    await lookupFn(hostname);
    return { broken: false, reason: 'lookup-ok' };
  } catch (err) {
    lookupErr = err;
  }

  if (!RETRYABLE_CODES.has(lookupErr?.code)) {
    return { broken: false, reason: 'non-retryable-error' };
  }

  const [resolve4Result, resolve6Result] = await Promise.allSettled([
    resolve4Fn(hostname),
    resolve6Fn(hostname),
  ]);
  const directLookupSucceeded = resolve4Result.status === 'fulfilled' || resolve6Result.status === 'fulfilled';

  // 本物の回線断は sudo を打っても直らない（lib/runtime/watchdog.mjs の「回線断中は再起動を
  // 見送る」プローブと同じ判断軸）。
  if (!directLookupSucceeded) {
    return { broken: false, reason: 'network-outage' };
  }

  return { broken: true, reason: 'resolver-cache' };
}

/**
 * 復旧コマンドを実行すべきかを判定する純粋関数。
 *
 * @param {object} args
 * @param {boolean} args.broken - verifyResolverBroken の結果
 * @param {{ lastAttemptAt?: number }} [args.previousState]
 * @param {number} args.now - 現在時刻（epoch ms）
 * @param {number} [args.minIntervalMs] - 既定 MIN_RECOVERY_INTERVAL_MS
 * @returns {{ shouldRun: boolean, reason: string }}
 */
export function evaluateRecoveryDecision({ broken, previousState, now, minIntervalMs = MIN_RECOVERY_INTERVAL_MS }) {
  if (!broken) return { shouldRun: false, reason: 'not-broken' };

  const lastAttemptAt = previousState?.lastAttemptAt;
  if (typeof lastAttemptAt !== 'number') return { shouldRun: true, reason: 'no-previous-attempt' };

  if (now - lastAttemptAt < minIntervalMs) return { shouldRun: false, reason: 'rate-limited' };

  return { shouldRun: true, reason: 'interval-elapsed' };
}

/**
 * RECOVERY_COMMANDS を順に実行する。1つ目が失敗しても2つ目は実行する
 * （sudoers が片方だけ許可というミス設定でも、両方の結果がログに残るように）。
 *
 * @param {object} [args]
 * @param {(cmd: string, args: string[]) => Promise<{stdout: string, stderr: string}>} [args.execFileFn]
 *   既定は util.promisify(child_process.execFile)
 * @param {Array<{step: string, cmd: string, args: string[]}>} [args.commands] - 既定 RECOVERY_COMMANDS
 * @returns {Promise<{ ok: boolean, results: Array, failedStep: string|null }>}
 */
export async function runRecoveryCommands({ execFileFn = execFileAsync, commands = RECOVERY_COMMANDS } = {}) {
  const results = [];
  let failedStep = null;

  for (const { step, cmd, args } of commands) {
    try {
      const { stdout, stderr } = await execFileFn(cmd, args);
      results.push({ step, ok: true, stdout, stderr });
    } catch (err) {
      results.push({ step, ok: false, error: err.message });
      if (failedStep === null) failedStep = step;
    }
  }

  return { ok: failedStep === null, results, failedStep };
}

/**
 * OS の名前解決の破損を検知し、必要なら能動的に復旧する。
 * lib/runtime/watchdog.mjs はこの関数だけを呼ぶ（内部の判定・排他・通知は全部ここに閉じる）。
 *
 * 復旧に成功したときは通知しない（勝手に直ることが目的で、直った報告は担当者の仕事を
 * 増やすだけ。ログには残す）。sudoers 未設定など人手でしか直せない失敗のときだけ、
 * 24時間に1回を上限に管理チャンネルへ通知する。
 *
 * @param {object} [args]
 * @param {import('../shared/logger.mjs').Logger} [args.logger] - 既定 createLogger('dns-recovery')
 * @param {() => Promise<{broken: boolean, reason: string}>} [args.verify] - 既定 verifyResolverBroken
 * @param {(opts: object) => Promise<object>} [args.runCommands] - 既定 runRecoveryCommands
 * @param {typeof acquireFileLock} [args.acquireLock] - 既定 lib/shared/file-lock.mjs の acquireFileLock
 * @param {string} [args.lockPath] - 既定 DEFAULT_LOCK_PATH
 * @param {number} [args.lockTimeoutMs] - 既定 LOCK_TIMEOUT_MS（2秒）
 * @param {string} [args.statePath] - 既定 DEFAULT_STATE_PATH
 * @param {number} [args.now] - 現在時刻（epoch ms）。テスト用に差し替え可能
 * @param {number} [args.minIntervalMs] - 既定 MIN_RECOVERY_INTERVAL_MS
 * @param {number} [args.notifyMinIntervalMs] - 既定 NOTIFY_MIN_INTERVAL_MS
 * @param {string} [args.channel] - 既定 ADMIN_CHANNEL
 * @param {typeof postWithRetry} [args.postWithRetryFn] - 既定 lib/runtime/failure-notify.mjs の postWithRetry
 * @param {boolean} [args.slackBotNotifications=true] - falseならmacOS通知だけを行う
 * @param {typeof defaultNotifyMacOS} [args.notifyMacOSFn] - 既定 lib/runtime/failure-notify.mjs の notifyMacOS
 * @returns {Promise<{ attempted: boolean, reason: string, ok: boolean }>}
 */
export async function attemptDnsRecovery({
  logger = createLogger('dns-recovery'),
  verify = verifyResolverBroken,
  runCommands = runRecoveryCommands,
  acquireLock = acquireFileLock,
  lockPath = DEFAULT_LOCK_PATH,
  lockTimeoutMs = LOCK_TIMEOUT_MS,
  statePath = DEFAULT_STATE_PATH,
  now = Date.now(),
  minIntervalMs = MIN_RECOVERY_INTERVAL_MS,
  notifyMinIntervalMs = NOTIFY_MIN_INTERVAL_MS,
  channel = ADMIN_CHANNEL,
  slackBotNotifications = true,
  postWithRetryFn = postWithRetry,
  notifyMacOSFn = defaultNotifyMacOS,
} = {}) {
  const { broken, reason: verifyReason } = await verify();
  if (!broken) {
    return { attempted: false, reason: verifyReason, ok: true };
  }

  // ロックを取りにいく前の下見。明らかにレート制限内ならロック競合を起こすだけ無駄。
  const preDecision = evaluateRecoveryDecision({ broken, previousState: readState(statePath), now, minIntervalMs });
  if (!preDecision.shouldRun) {
    logger.info(`OS resolver looks broken (${verifyReason}) but skipping recovery: ${preDecision.reason}`);
    return { attempted: false, reason: preDecision.reason, ok: true };
  }

  let lock;
  try {
    // ロックファイルの置き場所を先に作る。data/ が無いまま acquireLock を呼ぶと
    // ENOENT で throw し、下の catch が「誰かが復旧中」と誤読して復旧が永久に走らない。
    mkdirSync(dirname(lockPath), { recursive: true });
    lock = await acquireLock(lockPath, { timeoutMs: lockTimeoutMs });
  } catch (err) {
    logger.warn('DNS recovery lock busy — another process is already recovering, skipping without waiting', {
      error: err.message,
    });
    return { attempted: false, reason: 'lock-busy', ok: true };
  }

  try {
    // ロック取得後にもう一度読み直して判定する。ロック待ちの間に別プロセスが
    // 復旧を完了させている可能性があるため（7/28 のように同時間帯に複数の実行が
    // 再試行に入るケースでは、下見の時点ではまだ状態ファイルに反映されていない）。
    const previousState = readState(statePath);
    const decision = evaluateRecoveryDecision({ broken, previousState, now, minIntervalMs });
    if (!decision.shouldRun) {
      logger.info(`OS resolver looks broken (${verifyReason}) but another process already recovered while this one waited for the lock: ${decision.reason}`);
      return { attempted: false, reason: decision.reason, ok: true };
    }

    logger.warn(`OS resolver looks broken (${verifyReason}) — attempting recovery`, {
      steps: RECOVERY_COMMANDS.map((c) => c.step),
    });
    const result = await runCommands({});

    if (result.ok) {
      writeState(statePath, { ...previousState, lastAttemptAt: now, lastOk: true }, logger);
      logger.info('DNS recovery commands succeeded');
      return { attempted: true, reason: 'recovered', ok: true };
    }

    logger.error('DNS recovery command failed', { failedStep: result.failedStep, results: result.results });
    writeState(statePath, { ...previousState, lastAttemptAt: now, lastOk: false }, logger);

    const lastNotifiedAt = previousState?.lastNotifiedAt;
    const withinSuppressionWindow = typeof lastNotifiedAt === 'number' && now - lastNotifiedAt < notifyMinIntervalMs;
    if (!withinSuppressionWindow) {
      const text = buildFailureNotificationText(result.failedStep);
      const postResult = slackBotNotifications ? await postWithRetryFn(channel, text) : null;
      const notified = slackBotNotifications
        ? postResult.ok
        : await notifyMacOSFn('DNS auto-recovery failed', text.slice(0, 200), {});
      if (notified) {
        writeState(statePath, { ...previousState, lastAttemptAt: now, lastOk: false, lastNotifiedAt: now }, logger);
      } else if (slackBotNotifications) {
        logger.error('DNS recovery failure notification also failed on Slack; falling back to macOS notification', {
          slackError: postResult.error,
        });
        await notifyMacOSFn('DNS auto-recovery failed', text.slice(0, 200), {});
      }
    }

    return { attempted: true, reason: 'command-failed', ok: false };
  } finally {
    lock.release();
  }
}
