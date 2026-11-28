import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// logger をモック（ログ出力を抑制しつつ、warn/error の内容をテストから検証できる共有スパイにする）
const loggerSpy = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
};
vi.mock('../../lib/shared/logger.mjs', () => ({
  createLogger: () => loggerSpy,
}));

const { startWatchdog, withTimeout } = await import('../../lib/runtime/watchdog.mjs');

describe('withTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('promise が timeout より先に resolve すれば、その値で resolve する', async () => {
    const result = await withTimeout(Promise.resolve('ok'), 1000);
    expect(result).toBe('ok');
  });

  it('promise が timeout より先に reject すれば、その理由で reject する', async () => {
    const err = new Error('boom');
    await expect(withTimeout(Promise.reject(err), 1000)).rejects.toThrow('boom');
  });

  it('promise が pending のまま timeout を過ぎたら、label 付きエラーメッセージで reject する', async () => {
    // pending が resolve/reject しても外に漏れないよう .catch() を付けて unhandled rejection を防ぐ
    let resolvePending;
    const pending = new Promise((resolve) => {
      resolvePending = resolve;
    });
    const p = withTimeout(pending, 5000, 'app.start()');
    p.catch(() => {}); // unhandled rejection 抑制
    await vi.advanceTimersByTimeAsync(5000);
    await expect(p).rejects.toThrow('app.start() timeout after 5000ms');
    resolvePending(); // pending promise を後始末
  });

  it('label 省略時はデフォルト label "operation" でエラーメッセージを組み立てる', async () => {
    let resolvePending;
    const pending = new Promise((resolve) => {
      resolvePending = resolve;
    });
    const p = withTimeout(pending, 3000);
    p.catch(() => {}); // unhandled rejection 抑制
    await vi.advanceTimersByTimeAsync(3000);
    await expect(p).rejects.toThrow('operation timeout after 3000ms');
    resolvePending(); // pending promise を後始末
  });
});

function makeApp({ authTestImpl } = {}) {
  const client = {
    on: vi.fn(),
  };
  return {
    receiver: { client },
    client: {
      auth: {
        test: authTestImpl ?? vi.fn().mockResolvedValue({ ok: true }),
      },
    },
  };
}

// 閾値超過に到達するテストは probeExternal を必ず注入する。
// 省略するとデフォルトプローブが実ネットワークへ fetch し、テストが環境依存になるため。
const probeOk = () => vi.fn().mockResolvedValue(true);
const probeDead = () => vi.fn().mockResolvedValue(false);

describe('startWatchdog - active health check', () => {
  let exitSpy;

  beforeEach(() => {
    vi.useFakeTimers();
    loggerSpy.info.mockClear();
    loggerSpy.warn.mockClear();
    loggerSpy.error.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    exitSpy.mockRestore();
  });

  it('auth.test が成功し続ける限り exit しない', async () => {
    const app = makeApp();
    startWatchdog(app);

    // 10分経過させる
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('auth.test が UNHEALTHY_THRESHOLD_MS 以上失敗し続けたら exit(1) する', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probeOk() });

    // 4分進める（閾値3分を超える）
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(authTest).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('一度成功してから失敗し始めた場合でも閾値を超えたら exit(1) する', async () => {
    let callCount = 0;
    const authTest = vi.fn().mockImplementation(() => {
      callCount++;
      if (callCount <= 2) return Promise.resolve({ ok: true });
      return Promise.reject(new Error('network down'));
    });
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probeOk() });

    // 1分で2回成功
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(exitSpy).not.toHaveBeenCalled();

    // さらに4分失敗
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('失敗後に成功するとタイマーがリセットされ exit しない', async () => {
    let callCount = 0;
    const authTest = vi.fn().mockImplementation(() => {
      callCount++;
      // 最初の3回失敗 (1.5分)、その後ずっと成功
      if (callCount <= 3) return Promise.reject(new Error('transient'));
      return Promise.resolve({ ok: true });
    });
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app);

    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('auth.test がハング（10秒以内に応答しない）なら失敗扱い', async () => {
    // auth.test が永遠に pending の promise を返す
    const authTest = vi.fn().mockImplementation(() => new Promise(() => {}));
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probeOk() });

    // 4分進める
    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('app.client.auth.test が存在しない場合はヘルスチェックを開始しない', async () => {
    const client = { on: vi.fn() };
    const app = { receiver: { client } }; // app.client is missing
    startWatchdog(app);

    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('startWatchdog - DNS 自動復旧フック', () => {
  let exitSpy;

  beforeEach(() => {
    vi.useFakeTimers();
    loggerSpy.info.mockClear();
    loggerSpy.warn.mockClear();
    loggerSpy.error.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    exitSpy.mockRestore();
  });

  it('閾値超過＋プローブ成功で attemptDnsRecoveryFn が呼ばれる', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    const attemptDnsRecoveryFn = vi.fn().mockResolvedValue({ attempted: false, reason: 'lookup-ok', ok: true });
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probeOk(), attemptDnsRecoveryFn });

    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(attemptDnsRecoveryFn).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('attemptDnsRecoveryFn が reject しても process.exit(1) まで到達する', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    const attemptDnsRecoveryFn = vi.fn().mockRejectedValue(new Error('sudo blew up'));
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probeOk(), attemptDnsRecoveryFn });

    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(attemptDnsRecoveryFn).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('回線断（プローブも失敗）で exit を見送っている間は attemptDnsRecoveryFn を呼ばない', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    const attemptDnsRecoveryFn = vi.fn();
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probeDead(), attemptDnsRecoveryFn });

    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).not.toHaveBeenCalled();
    expect(attemptDnsRecoveryFn).not.toHaveBeenCalled();
  });

  it('既定では本物を呼ばない（no-op）。渡さなくても exit(1) は動く', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probeOk() });

    for (let i = 0; i < 8; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe('startWatchdog - ネットワーク断判別（Issue #9）', () => {
  let exitSpy;

  beforeEach(() => {
    vi.useFakeTimers();
    loggerSpy.info.mockClear();
    loggerSpy.warn.mockClear();
    loggerSpy.error.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    exitSpy.mockRestore();
  });

  it('閾値超過でも外部プローブが失敗（回線断）なら exit せず warn で待つ', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('getaddrinfo ENOTFOUND slack.com'));
    const probe = probeDead();
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probe });

    // 6分進める（閾値3分を大きく超える）
    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(probe).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(
      loggerSpy.warn.mock.calls.some(([msg]) => msg.includes('network outage'))
    ).toBe(true);
  });

  it('プローブは閾値超過時にだけ呼ばれる（30秒ごとの失敗では撃たない）', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    const probe = probeOk();
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probe });

    // 2分（閾値未満）ではプローブ未呼び出し
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(probe).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();

    // 閾値を超えると呼ばれて exit
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(probe).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('回線断が明けて Slack だけ死んでいれば、次の閾値超過チェックで exit する', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    // 最初の2回の閾値超過チェックは回線断、その後は回線回復
    const probe = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probe });

    // 3.5分 = 閾値超過チェック2回分（180s到達の6回目と7回目）。回線断なので exit しない
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(probe).toHaveBeenCalledTimes(2);
    expect(exitSpy).not.toHaveBeenCalled();

    // さらに30秒（回線回復後の閾値超過チェック → exit）
    await vi.advanceTimersByTimeAsync(30_000);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('プローブが例外を投げても watchdog は死なず、回線断（プローブ失敗）として扱う', async () => {
    const authTest = vi.fn().mockRejectedValue(new Error('network down'));
    const probe = vi.fn().mockRejectedValue(new Error('probe exploded'));
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probe });

    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(probe).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('回線断からの回復後に auth.test も回復すれば unhealthy はリセットされ exit しない', async () => {
    let callCount = 0;
    // 8回失敗（4分、うち閾値超過分は回線断で exit 回避）→ 以降ずっと成功
    const authTest = vi.fn().mockImplementation(() => {
      callCount++;
      if (callCount <= 8) return Promise.reject(new Error('network down'));
      return Promise.resolve({ ok: true });
    });
    const probe = probeDead();
    const app = makeApp({ authTestImpl: authTest });
    startWatchdog(app, { probeExternal: probe });

    for (let i = 0; i < 24; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
    }

    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('startWatchdog - サーバー ping 途絶（260924 実例）', () => {
  let exitSpy;

  beforeEach(() => {
    vi.useFakeTimers();
    loggerSpy.info.mockClear();
    loggerSpy.warn.mockClear();
    loggerSpy.error.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    exitSpy.mockRestore();
  });

  // SocketModeClient.websocket.websocket（ws インスタンス）を模した EventEmitter を持つ app
  function makeAppWithSocket() {
    const clientHandlers = {};
    const ws = new EventEmitter();
    const client = {
      on: vi.fn((event, handler) => { clientHandlers[event] = handler; }),
      websocket: { websocket: ws },
    };
    const app = {
      receiver: { client },
      client: { auth: { test: vi.fn().mockResolvedValue({ ok: true }) } },
    };
    return { app, client, ws, clientHandlers };
  }

  async function advanceMinutes(minutes, onTick = () => {}) {
    for (let i = 0; i < minutes * 2; i++) {
      onTick();
      await vi.advanceTimersByTimeAsync(30_000);
    }
  }

  it('接続中で ping が届き続ける限り exit しない', async () => {
    const { app, ws } = makeAppWithSocket();
    startWatchdog(app, { probeExternal: probeOk() });

    await advanceMinutes(10, () => ws.emit('ping'));

    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('接続中のまま ping が3分以上途絶え、外部疎通があれば exit(1) する', async () => {
    const { app } = makeAppWithSocket();
    startWatchdog(app, { probeExternal: probeOk() });

    await advanceMinutes(4);

    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('ping 途絶でも外部プローブが失敗（回線断）なら exit せず warn で待つ', async () => {
    const { app } = makeAppWithSocket();
    const probe = probeDead();
    startWatchdog(app, { probeExternal: probe });

    await advanceMinutes(4);

    expect(probe).toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(loggerSpy.warn).toHaveBeenCalledWith(expect.stringContaining('No server ping'));
  });

  it('再接続で新しい ws に切り替わったら、その ws の ping で監視を続ける', async () => {
    const { app, client, clientHandlers } = makeAppWithSocket();
    startWatchdog(app, { probeExternal: probeOk() });

    await advanceMinutes(2);
    const newWs = new EventEmitter();
    client.websocket = { websocket: newWs };
    clientHandlers.connected();

    await advanceMinutes(10, () => newWs.emit('ping'));

    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('ws が見つからない場合は ping 監視を行わない', async () => {
    const app = makeApp();
    startWatchdog(app, { probeExternal: probeOk() });

    await advanceMinutes(10);

    expect(exitSpy).not.toHaveBeenCalled();
  });
});
