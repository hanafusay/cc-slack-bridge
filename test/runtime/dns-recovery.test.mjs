import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'node:dns';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../../lib/runtime/dns-fallback.mjs'; // 副作用: dns.lookup にパッチを当てる
import { acquireFileLock } from '../../lib/shared/file-lock.mjs';
import {
  RECOVERY_COMMANDS,
  MIN_RECOVERY_INTERVAL_MS,
  NOTIFY_MIN_INTERVAL_MS,
  PROBE_HOSTNAME,
  verifyResolverBroken,
  evaluateRecoveryDecision,
  runRecoveryCommands,
  attemptDnsRecovery,
} from '../../lib/runtime/dns-recovery.mjs';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

function eaiError(code) {
  const err = new Error(`getaddrinfo ${code}`);
  err.code = code;
  return err;
}

describe('dns-fallback パッチの前提（既定 lookupFn の根拠）', () => {
  it('dns.promises.lookup は dns.lookup のパッチを受けない', () => {
    expect(dns.promises.lookup).not.toBe(dns.lookup);
  });
});

describe('verifyResolverBroken', () => {
  it('lookup が成功したら broken:false / lookup-ok。resolve4/6 は呼ばない', async () => {
    const lookupFn = vi.fn().mockResolvedValue({ address: '1.2.3.4', family: 4 });
    const resolve4Fn = vi.fn();
    const resolve6Fn = vi.fn();

    const result = await verifyResolverBroken({ hostname: PROBE_HOSTNAME, lookupFn, resolve4Fn, resolve6Fn });

    expect(result).toEqual({ broken: false, reason: 'lookup-ok' });
    expect(resolve4Fn).not.toHaveBeenCalled();
    expect(resolve6Fn).not.toHaveBeenCalled();
  });

  it('ENOTFOUND/EAI_AGAIN 以外の失敗は broken:false / non-retryable-error。resolve4/6 は呼ばない', async () => {
    const lookupFn = vi.fn().mockRejectedValue(eaiError('EPERM'));
    const resolve4Fn = vi.fn();
    const resolve6Fn = vi.fn();

    const result = await verifyResolverBroken({ hostname: PROBE_HOSTNAME, lookupFn, resolve4Fn, resolve6Fn });

    expect(result).toEqual({ broken: false, reason: 'non-retryable-error' });
    expect(resolve4Fn).not.toHaveBeenCalled();
    expect(resolve6Fn).not.toHaveBeenCalled();
  });

  it('ENOTFOUND かつ resolve4/6 も両方失敗 → broken:false / network-outage（本物の回線断）', async () => {
    const lookupFn = vi.fn().mockRejectedValue(eaiError('ENOTFOUND'));
    const resolve4Fn = vi.fn().mockRejectedValue(new Error('no v4'));
    const resolve6Fn = vi.fn().mockRejectedValue(new Error('no v6'));

    const result = await verifyResolverBroken({ hostname: PROBE_HOSTNAME, lookupFn, resolve4Fn, resolve6Fn });

    expect(result).toEqual({ broken: false, reason: 'network-outage' });
  });

  it('ENOTFOUND かつ resolve4 が成功 → broken:true / resolver-cache', async () => {
    const lookupFn = vi.fn().mockRejectedValue(eaiError('ENOTFOUND'));
    const resolve4Fn = vi.fn().mockResolvedValue(['52.196.128.139']);
    const resolve6Fn = vi.fn().mockRejectedValue(new Error('no v6'));

    const result = await verifyResolverBroken({ hostname: PROBE_HOSTNAME, lookupFn, resolve4Fn, resolve6Fn });

    expect(result).toEqual({ broken: true, reason: 'resolver-cache' });
  });

  it('EAI_AGAIN かつ resolve6 だけ成功 → broken:true / resolver-cache', async () => {
    const lookupFn = vi.fn().mockRejectedValue(eaiError('EAI_AGAIN'));
    const resolve4Fn = vi.fn().mockRejectedValue(new Error('no v4'));
    const resolve6Fn = vi.fn().mockResolvedValue(['2606:4700::1111']);

    const result = await verifyResolverBroken({ hostname: PROBE_HOSTNAME, lookupFn, resolve4Fn, resolve6Fn });

    expect(result).toEqual({ broken: true, reason: 'resolver-cache' });
  });
});

describe('evaluateRecoveryDecision', () => {
  it('broken:false なら previousState に関わらず常に false', () => {
    expect(evaluateRecoveryDecision({ broken: false, previousState: undefined, now: 1000 }))
      .toEqual({ shouldRun: false, reason: 'not-broken' });
    expect(evaluateRecoveryDecision({ broken: false, previousState: { lastAttemptAt: 0 }, now: 1000 }))
      .toEqual({ shouldRun: false, reason: 'not-broken' });
  });

  it('前回なし → true', () => {
    expect(evaluateRecoveryDecision({ broken: true, previousState: {}, now: 1000 }))
      .toEqual({ shouldRun: true, reason: 'no-previous-attempt' });
    expect(evaluateRecoveryDecision({ broken: true, previousState: undefined, now: 1000 }))
      .toEqual({ shouldRun: true, reason: 'no-previous-attempt' });
  });

  it('レート制限内 → false', () => {
    const now = 1_000_000;
    const previousState = { lastAttemptAt: now - (MIN_RECOVERY_INTERVAL_MS - 1) };
    expect(evaluateRecoveryDecision({ broken: true, previousState, now }))
      .toEqual({ shouldRun: false, reason: 'rate-limited' });
  });

  it('レート制限超過後 → true', () => {
    const now = 1_000_000;
    const previousState = { lastAttemptAt: now - MIN_RECOVERY_INTERVAL_MS };
    expect(evaluateRecoveryDecision({ broken: true, previousState, now }))
      .toEqual({ shouldRun: true, reason: 'interval-elapsed' });
  });
});

describe('runRecoveryCommands', () => {
  it('argv が RECOVERY_COMMANDS と一字一句一致する（sudoers との食い違いを検出する回帰テスト）', async () => {
    const execFileFn = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });

    await runRecoveryCommands({ execFileFn });

    expect(execFileFn).toHaveBeenCalledTimes(RECOVERY_COMMANDS.length);
    RECOVERY_COMMANDS.forEach((command, i) => {
      expect(execFileFn.mock.calls[i]).toEqual([command.cmd, command.args]);
    });
  });

  it('1つ目が失敗しても2つ目は実行する', async () => {
    const execFileFn = vi.fn()
      .mockRejectedValueOnce(new Error('flush failed'))
      .mockResolvedValueOnce({ stdout: '', stderr: '' });

    const result = await runRecoveryCommands({ execFileFn });

    expect(execFileFn).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe('flush');
  });

  it('両方成功したら ok:true / failedStep:null', async () => {
    const execFileFn = vi.fn().mockResolvedValue({ stdout: '', stderr: '' });

    const result = await runRecoveryCommands({ execFileFn });

    expect(result).toMatchObject({ ok: true, failedStep: null });
  });

  it('2つ目だけ失敗したら failedStep は2つ目のステップ名になる', async () => {
    const execFileFn = vi.fn()
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockRejectedValueOnce(new Error('hup failed'));

    const result = await runRecoveryCommands({ execFileFn });

    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe('hup');
  });
});

describe('attemptDnsRecovery', () => {
  let dir;
  let statePath;
  let lockPath;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cc-slack-bridge-dns-recovery-'));
    statePath = join(dir, 'state.json');
    lockPath = join(dir, 'lock');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const baseArgs = () => ({
    logger: makeLogger(),
    statePath,
    lockPath,
    lockTimeoutMs: 200,
    channel: 'CADMIN',
  });

  it('正常時（broken:false）はロック取得も execFile も発生しない', async () => {
    const verify = vi.fn().mockResolvedValue({ broken: false, reason: 'lookup-ok' });
    const runCommands = vi.fn();
    const acquireLock = vi.fn(acquireFileLock);
    const postWithRetryFn = vi.fn();
    const notifyMacOSFn = vi.fn();

    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      acquireLock,
      postWithRetryFn,
      notifyMacOSFn,
      now: 1_000_000,
    });

    expect(result).toEqual({ attempted: false, reason: 'lookup-ok', ok: true });
    expect(acquireLock).not.toHaveBeenCalled();
    expect(runCommands).not.toHaveBeenCalled();
    expect(postWithRetryFn).not.toHaveBeenCalled();
    expect(notifyMacOSFn).not.toHaveBeenCalled();
    expect(existsSync(statePath)).toBe(false);
  });

  it('壊れている＋初回 → コマンド実行・状態書き込み・通知しない', async () => {
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn().mockResolvedValue({ ok: true, results: [], failedStep: null });
    const postWithRetryFn = vi.fn();
    const notifyMacOSFn = vi.fn();

    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      postWithRetryFn,
      notifyMacOSFn,
      now: 1_000_000,
    });

    expect(result).toEqual({ attempted: true, reason: 'recovered', ok: true });
    expect(runCommands).toHaveBeenCalledTimes(1);
    expect(postWithRetryFn).not.toHaveBeenCalled();
    expect(notifyMacOSFn).not.toHaveBeenCalled();

    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(state).toMatchObject({ lastAttemptAt: 1_000_000, lastOk: true });
  });

  it('直後の再呼び出しはレート制限で実行しない', async () => {
    writeFileSync(statePath, JSON.stringify({ lastAttemptAt: 1_000_000, lastOk: true }));
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn();

    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      now: 1_000_000 + 1000, // MIN_RECOVERY_INTERVAL_MS 未満しか経っていない
    });

    expect(result).toEqual({ attempted: false, reason: 'rate-limited', ok: true });
    expect(runCommands).not.toHaveBeenCalled();
  });

  it('コマンド失敗時のみ通知が1回、本文に手動復旧コマンドを含む', async () => {
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn().mockResolvedValue({
      ok: false,
      failedStep: 'flush',
      results: [{ step: 'flush', ok: false, error: 'sudo: a password is required' }],
    });
    const postWithRetryFn = vi.fn().mockResolvedValue({ ok: true });
    const notifyMacOSFn = vi.fn();

    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      postWithRetryFn,
      notifyMacOSFn,
      now: 1_000_000,
    });

    expect(result).toEqual({ attempted: true, reason: 'command-failed', ok: false });
    expect(postWithRetryFn).toHaveBeenCalledTimes(1);
    const [channel, text] = postWithRetryFn.mock.calls[0];
    expect(channel).toBe('CADMIN');
    expect(text).toContain('sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder');
    expect(text).toContain('flush');
    expect(notifyMacOSFn).not.toHaveBeenCalled();

    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(state.lastNotifiedAt).toBe(1_000_000);
  });

  it('Slack 通知も失敗したら macOS 通知にフォールバックする', async () => {
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn().mockResolvedValue({ ok: false, failedStep: 'flush', results: [] });
    const postWithRetryFn = vi.fn().mockResolvedValue({ ok: false, error: 'fetch failed' });
    const notifyMacOSFn = vi.fn().mockResolvedValue(true);

    await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      postWithRetryFn,
      notifyMacOSFn,
      now: 1_000_000,
    });

    expect(notifyMacOSFn).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('BotオフのDNS通知はmacOSの成否だけで記録を進める: %s', async (macOSOk) => {
    const postWithRetryFn = vi.fn();
    const notifyMacOSFn = vi.fn().mockResolvedValue(macOSOk);
    await attemptDnsRecovery({
      ...baseArgs(), slackBotNotifications: false,
      verify: vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' }),
      runCommands: vi.fn().mockResolvedValue({ ok: false, failedStep: 'flush', results: [] }),
      postWithRetryFn, notifyMacOSFn, now: 1_000_000,
    });
    expect(postWithRetryFn).not.toHaveBeenCalled();
    expect(notifyMacOSFn).toHaveBeenCalledTimes(1);
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    expect(state.lastNotifiedAt).toBe(macOSOk ? 1_000_000 : undefined);
    await attemptDnsRecovery({
      ...baseArgs(), slackBotNotifications: false,
      verify: vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' }),
      runCommands: vi.fn().mockResolvedValue({ ok: false, failedStep: 'flush', results: [] }),
      postWithRetryFn, notifyMacOSFn, now: 1_000_000 + MIN_RECOVERY_INTERVAL_MS,
    });
    expect(postWithRetryFn).not.toHaveBeenCalled();
    expect(notifyMacOSFn).toHaveBeenCalledTimes(macOSOk ? 1 : 2);
  });

  it('抑止期間内の再失敗では再通知しない', async () => {
    writeFileSync(statePath, JSON.stringify({ lastAttemptAt: 0, lastOk: false, lastNotifiedAt: 1_000_000 }));
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn().mockResolvedValue({ ok: false, failedStep: 'flush', results: [] });
    const postWithRetryFn = vi.fn();

    const now = 1_000_000 + NOTIFY_MIN_INTERVAL_MS - 1;
    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      postWithRetryFn,
      now,
    });

    expect(result).toEqual({ attempted: true, reason: 'command-failed', ok: false });
    expect(postWithRetryFn).not.toHaveBeenCalled();
  });

  it('抑止期間を過ぎたら再失敗で再通知する', async () => {
    writeFileSync(statePath, JSON.stringify({ lastAttemptAt: 0, lastOk: false, lastNotifiedAt: 1_000_000 }));
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn().mockResolvedValue({ ok: false, failedStep: 'flush', results: [] });
    const postWithRetryFn = vi.fn().mockResolvedValue({ ok: true });

    const now = 1_000_000 + NOTIFY_MIN_INTERVAL_MS;
    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      postWithRetryFn,
      now,
    });

    expect(result.ok).toBe(false);
    expect(postWithRetryFn).toHaveBeenCalledTimes(1);
  });

  it('ロック競合時は待たずに諦める', async () => {
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn();
    const acquireLock = vi.fn().mockRejectedValue(new Error('Timed out waiting for file lock'));

    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      acquireLock,
      now: 1_000_000,
    });

    expect(result).toEqual({ attempted: false, reason: 'lock-busy', ok: true });
    expect(runCommands).not.toHaveBeenCalled();
  });

  it('状態ファイル破損時は「前回なし」に倒し、復旧を試みる', async () => {
    writeFileSync(statePath, 'not valid json {{{');
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn().mockResolvedValue({ ok: true, results: [], failedStep: null });

    const result = await attemptDnsRecovery({
      ...baseArgs(),
      verify,
      runCommands,
      now: 1_000_000,
    });

    expect(result).toEqual({ attempted: true, reason: 'recovered', ok: true });
    expect(runCommands).toHaveBeenCalledTimes(1);
  });

  it('複数呼び出しが同時にロックを取り合っても、片方だけが実行しもう片方は諦める', async () => {
    // ロック待ちの間に先着側が完了して state を更新するため、後着側はロック取得後の
    // 再判定で rate-limited に倒れる（先着中に諦めて lock-busy になる場合もある）。
    const verify = vi.fn().mockResolvedValue({ broken: true, reason: 'resolver-cache' });
    const runCommands = vi.fn().mockImplementation(() => new Promise((resolve) => {
      setTimeout(() => resolve({ ok: true, results: [], failedStep: null }), 50);
    }));

    const [first, second] = await Promise.all([
      attemptDnsRecovery({ ...baseArgs(), verify, runCommands, now: 1_000_000 }),
      attemptDnsRecovery({ ...baseArgs(), verify, runCommands, now: 1_000_000 }),
    ]);

    const attempts = [first, second].filter((r) => r.attempted);
    const skipped = [first, second].filter((r) => !r.attempted);
    expect(runCommands).toHaveBeenCalledTimes(1);
    expect(attempts).toHaveLength(1);
    expect(skipped).toHaveLength(1);
    expect(['lock-busy', 'rate-limited']).toContain(skipped[0].reason);
  });
});
