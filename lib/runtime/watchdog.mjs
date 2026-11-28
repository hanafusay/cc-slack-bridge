/**
 * watchdog.mjs — Socket Mode listener の生存監視。
 *
 * 3系統の監視を組み合わせる:
 *   1. イベント駆動: SocketModeClient の connected/disconnecting/close
 *      イベントで切断状態を追跡し、3分継続で exit(1)
 *   1b. サーバー ping 監視: 接続中なのに Slack からの WebSocket ping が
 *      3分届かなければ exit(1)（外部プローブも失敗する回線断の間は見送る）
 *   2. アクティブヘルスチェック: app.client.auth.test() を30秒間隔で叩き、
 *      3分間成功が無ければ exit(1)
 *
 * どちらかが不健全判定を出せば exit する冗長構成。launchd の
 * KeepAlive: true がプロセスを自動再起動する。
 *
 * 背景: Bolt v4 Socket Mode は pong タイムアウトが連続しても
 * すぐに close イベントを発火させないケースがあり、
 * イベント駆動単体ではハング状態を検知できない（2026-04-23 実例）。
 */

import { createLogger } from '../shared/logger.mjs';

const logger = createLogger('watchdog');

/** イベント駆動: 切断状態がこの秒数続いたら exit */
const EVENT_DISCONNECT_THRESHOLD_MS = 3 * 60 * 1000;
const EVENT_CHECK_INTERVAL_MS = 30 * 1000;

/**
 * サーバー ping 途絶: 「接続中」のまま Slack からの ping がこの時間届かなければ exit。
 *
 * 背景（2026-09-24 実例）: pong タイムアウトの後、@slack/socket-mode 2.0.5 は close frame を
 * 送って応答を待つが、応答が返らず close イベントが発火しないまま止まった。SocketModeClient は
 * 接続中のままなのでイベント駆動では検知できず、auth.test（HTTP）も回復していたため
 * アクティブヘルスチェックも通り、15:39〜17:08 の約1.5時間ライブイベントを1件も受信しなかった。
 * Slack は通常30秒以内の間隔で ping を送る（ライブラリの serverPingTimeoutMS 既定値が30秒）。
 */
const SERVER_PING_STALE_THRESHOLD_MS = 3 * 60 * 1000;

/** アクティブヘルスチェック */
const HEALTH_CHECK_INTERVAL_MS = 30 * 1000;
const HEALTH_CHECK_TIMEOUT_MS = 10 * 1000;
const UNHEALTHY_THRESHOLD_MS = 3 * 60 * 1000;

/**
 * ネットワーク断判別プローブ（Issue #9、260821調査）。
 *
 * auth.test タイムアウトの実態は、Slack 側の異常ではなく Mac の回線が数十秒〜3分
 * 失われる持続断だった（WebSocket 切断・DNS の getaddrinfo ENOTFOUND と毎回同時に
 * 発生し、ルーティンが走らない深夜無負荷帯にも起きる）。回線断中に exit しても
 * launchd が再起動した先で同じ断に当たるだけで、復旧には何も寄与せず、再起動ログの
 * ノイズだけが残る。そこで再起動の直前に Slack 以外の外部ホストへ疎通確認し、
 * そこも死んでいれば「回線断」と判別して exit を見送る。
 *
 * プローブ先はあえてホスト名でアクセスする。DNS が死んでいる状態も Slack へは
 * 到達できないので「再起動しても直らない」側に分類したいため。応答の status は
 * 見ない（4xx でも応答が返れば疎通はある）。
 */
const NETWORK_PROBE_URL = 'https://one.one.one.one/';
const NETWORK_PROBE_TIMEOUT_MS = 5 * 1000;

async function defaultProbeExternalReachability() {
  try {
    await fetch(NETWORK_PROBE_URL, {
      method: 'HEAD',
      signal: AbortSignal.timeout(NETWORK_PROBE_TIMEOUT_MS),
    });
    return true;
  } catch {
    return false;
  }
}

export function withTimeout(promise, timeoutMs, label = 'operation') {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs)
    ),
  ]);
}

/**
 * SocketModeClient の接続イベント + auth.test アクティブヘルスチェックで
 * listener の生存監視を行い、3分以上の不健全でプロセスを exit する。
 * ただし外部プローブも失敗する回線断の間は exit を見送る（Issue #9）。
 *
 * @param {import('@slack/bolt').App} app - Bolt App instance
 * @param {Object} [options]
 * @param {() => Promise<boolean>} [options.probeExternal] - テスト用の差し替え口。
 *   省略時は defaultProbeExternalReachability。
 * @param {(opts: object) => Promise<object>} [options.attemptDnsRecoveryFn] - lib/runtime/dns-recovery.mjs の
 *   attemptDnsRecovery。既定は no-op（本物を渡すのは bin/listener.mjs 側の責務）。
 *
 *   意図: この関数は sudo コマンドと Slack 投稿を伴う副作用を持つ。既定を本物にすると、
 *   差し替えを忘れた既存テストが黙って実際の sudo と Slack 投稿を呼んでしまう
 *   probeExternal（既定が本物の
 *   ネットワーク疎通確認）とはあえて扱いを変えている。
 */
export function startWatchdog(app, {
  probeExternal = defaultProbeExternalReachability,
  attemptDnsRecoveryFn = async () => {},
} = {}) {
  startEventWatchdog(app, probeExternal);
  startActiveHealthCheck(app, probeExternal, attemptDnsRecoveryFn);
}

function startEventWatchdog(app, probeExternal) {
  const client = app.receiver?.client;
  if (!client) {
    logger.error('SocketModeClient not found — event watchdog disabled');
    return;
  }

  let lastConnectedAt = Date.now();
  let isConnected = true;
  let lastServerPingAt = Date.now();
  let pingWatchedSocket = null;
  let probing = false;

  // SocketModeClient.websocket（SlackWebSocket）の内側にある ws インスタンスへ ping の
  // リスナーを付ける。接続ごとに ws が作り直されるので、connected のたびに付け直す。
  // ライブラリ内部の構造が変わって ws が見つからない場合は ping 監視だけ無効になる。
  const watchServerPing = () => {
    const ws = client.websocket?.websocket;
    if (!ws || typeof ws.on !== 'function' || ws === pingWatchedSocket) return;
    pingWatchedSocket = ws;
    lastServerPingAt = Date.now();
    ws.on('ping', () => {
      lastServerPingAt = Date.now();
    });
  };
  watchServerPing();

  client.on('connected', () => {
    lastConnectedAt = Date.now();
    isConnected = true;
    logger.info('WebSocket connected');
    watchServerPing();
  });

  client.on('disconnecting', () => {
    isConnected = false;
    logger.info('WebSocket disconnecting');
  });

  client.on('reconnecting', () => {
    isConnected = false;
    logger.info('WebSocket reconnecting');
  });

  client.on('close', () => {
    isConnected = false;
    logger.info('WebSocket closed');
  });

  client.on('error', (err) => {
    logger.error('WebSocket error', { message: err?.message });
  });

  const checkServerPing = async () => {
    if (!pingWatchedSocket || probing) return;
    const staleMs = Date.now() - lastServerPingAt;
    if (staleMs < SERVER_PING_STALE_THRESHOLD_MS) return;
    const staleSec = Math.round(staleMs / 1000);

    probing = true;
    let externallyReachable = false;
    try {
      externallyReachable = (await probeExternal()) === true;
    } catch {
      externallyReachable = false;
    } finally {
      probing = false;
    }

    if (!externallyReachable) {
      logger.warn(
        `No server ping for ${staleSec}s but external probe also failed — network outage; restart would not help, waiting for recovery`
      );
      return;
    }

    logger.error(
      `WebSocket reports connected but no server ping for ${staleSec}s (threshold: ${SERVER_PING_STALE_THRESHOLD_MS / 1000}s) — exiting for launchd restart`
    );
    process.exit(1);
  };

  const timer = setInterval(() => {
    if (isConnected) {
      lastConnectedAt = Date.now();
      checkServerPing();
      return;
    }

    const disconnectedMs = Date.now() - lastConnectedAt;
    const disconnectedSec = Math.round(disconnectedMs / 1000);

    if (disconnectedMs >= EVENT_DISCONNECT_THRESHOLD_MS) {
      logger.error(
        `WebSocket disconnected for ${disconnectedSec}s (threshold: ${EVENT_DISCONNECT_THRESHOLD_MS / 1000}s) — exiting for launchd restart`
      );
      process.exit(1);
    }

    logger.info(`WebSocket disconnected for ${disconnectedSec}s — waiting for reconnect`);
  }, EVENT_CHECK_INTERVAL_MS);

  timer.unref();
  logger.info(
    `Event watchdog started (threshold: ${EVENT_DISCONNECT_THRESHOLD_MS / 1000}s, interval: ${EVENT_CHECK_INTERVAL_MS / 1000}s)`
  );
}

function startActiveHealthCheck(app, probeExternal, attemptDnsRecoveryFn) {
  if (typeof app?.client?.auth?.test !== 'function') {
    logger.error('app.client.auth.test not found — active health check disabled');
    return;
  }

  let lastHealthyAt = Date.now();

  const check = async () => {
    try {
      await withTimeout(app.client.auth.test(), HEALTH_CHECK_TIMEOUT_MS, 'auth.test');
      lastHealthyAt = Date.now();
    } catch (err) {
      const unhealthyMs = Date.now() - lastHealthyAt;
      const unhealthySec = Math.round(unhealthyMs / 1000);

      if (unhealthyMs >= UNHEALTHY_THRESHOLD_MS) {
        // 閾値超過時だけプローブを撃つ（平常時の外部通信を増やさない）。
        // プローブ実装の例外で watchdog 自体が死なないよう、失敗扱いに畳む。
        let externallyReachable = false;
        try {
          externallyReachable = (await probeExternal()) === true;
        } catch {
          externallyReachable = false;
        }

        if (!externallyReachable) {
          // lastHealthyAt は維持する。回線が戻っても Slack だけ死んでいれば、
          // 次の閾値超過チェックでプローブ成功→再起動へ進める。
          logger.warn(
            `auth.test unhealthy for ${unhealthySec}s but external probe also failed — network outage; restart would not help, waiting for recovery`
          );
          return;
        }

        logger.error(
          `auth.test unhealthy for ${unhealthySec}s (threshold: ${UNHEALTHY_THRESHOLD_MS / 1000}s, last error: ${err.message}) — exiting for launchd restart`
        );
        // listener が起動する claude/codex CLI の対話応答子プロセスも
        // 同じ弱点（OS の名前解決が壊れると届かない）を持つ。2026-08-02 の51分クラッシュ
        // ループはまさにこの経路だった。exit(1) は従来どおり行う ── 名前解決を直しても
        // WebSocket 側がゾンビ化している可能性は別の層の問題なので、両方の対策を並行させる。
        try {
          await attemptDnsRecoveryFn({ logger });
        } catch {
          // ベストエフォート。失敗しても再起動のフローは止めない。
        }
        process.exit(1);
      }

      logger.warn(
        `auth.test failed (${unhealthySec}s unhealthy, error: ${err.message}) — waiting for recovery`
      );
    }
  };

  const timer = setInterval(() => {
    check();
  }, HEALTH_CHECK_INTERVAL_MS);
  timer.unref();

  logger.info(
    `Active health check started (threshold: ${UNHEALTHY_THRESHOLD_MS / 1000}s, interval: ${HEALTH_CHECK_INTERVAL_MS / 1000}s)`
  );
}
